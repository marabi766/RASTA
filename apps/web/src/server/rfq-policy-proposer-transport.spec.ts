/** @jest-environment node */
import { procurementProfile, rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { pageContext } from './page-context';
import { policyProposer } from './rfq-policy-proposer-transport';
import type { WebSession } from './session';
import { mintSubmissionId } from './submission';

const origin = 'http://gateway.test:3000';
const policies = origin + '/v1/purchase-order-policies';
const id = 'POP_01J5VYX48SHT98YGRH9D9NMNXJ';
const otherId = 'POP_01J5VYX48SHT98YGRH9D9NMNXK';
const detail = policies + '/' + id;
const union = 'ORG-UNION';
const buyer = 'ORG-BUYER';
const step = {
  authorityOrganizationId: buyer,
  role: 'ORGANIZATION_ADMIN',
  label: 'بررسی محرمانه خرید',
  minAmountMinor: '9007199254740993',
  maxAmountMinor: '9007199254740994',
};
const steps = [step, { authorityOrganizationId: buyer, role: step.role, label: 'تأیید نهایی' }];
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

function member(
  organizationId = union,
  roles = ['UNION_ADMIN'],
  extra: Record<string, unknown> = {},
): WebSession {
  const now = Math.floor(Date.now() / 1000);
  return {
    subject: 'subject',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles, {
      sub: 'subject',
      rasta_uid: 'USR-PROPOSER',
      ...extra,
    }),
    accessTokenExpiresAt: now + 3600,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: now,
  };
}

function form(session: WebSession, confirmation?: string): FormData {
  const data = new FormData();
  data.set('csrf', session.csrfToken);
  data.set('context', pageContext(session));
  if (confirmation === undefined) {
    data.set('submission', mintSubmissionId(session));
    data.set('organizationId', buyer);
    data.set('steps', JSON.stringify(steps));
  } else {
    data.set('confirmation', confirmation);
    data.set('confirmed', 'yes');
  }
  return data;
}

function confirmationFields(confirmation: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(confirmation.split('.')[0]!, 'base64url').toString());
}

function scenario() {
  const session = member();
  const proposal = form(session);
  const policy = {
    id,
    authorOrganizationId: union,
    organizationId: buyer,
    workflowKey: 'procurement.purchase_order',
    status: 'DRAFT',
    version: 1,
    steps: steps.map((s, i) => ({ ...s, stepOrder: i + 1 })),
    createdAt: '2026-01-01T10:00:00.000Z',
    submittedAt: null as string | null,
    decidedAt: null,
    rejectionReason: null,
  };
  let created = false;
  const send = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(async (target, init) => {
    const url = String(target);
    if (url === policies && init?.method === 'POST' && !created) {
      created = true;
      return Response.json({ id, version: 1 }, { status: 201 });
    }
    if (created && url === detail && init?.method === 'GET') return Response.json(policy);
    if (
      created &&
      url === detail + '/submit' &&
      init?.method === 'POST' &&
      policy.status === 'DRAFT' &&
      init.body === JSON.stringify({ expectedVersion: policy.version })
    ) {
      policy.status = 'PENDING_PLATFORM_APPROVAL';
      policy.version++;
      policy.submittedAt = '2026-01-01T11:00:00.000Z';
      return Response.json({ id, version: policy.version });
    }
    return Response.json({ code: 'OPTIMISTIC_LOCK_FAILED' }, { status: 409 });
  });
  const proposer = policyProposer(send);
  async function draft(): Promise<string> {
    const result = await proposer.create(session, proposal);
    if (result.kind !== 'DRAFT') throw new Error('Expected verified draft');
    expect(result).toEqual({ kind: 'DRAFT', id, version: 1, confirmation: expect.any(String) });
    return result.confirmation;
  }
  const calls = () => send.mock.calls.map(([url, init]) => [init?.method, String(url)]);
  const headers = (index: number) => new Headers(send.mock.calls[index]?.[1]?.headers);
  return { session, proposal, policy, send, proposer, draft, calls, headers };
}

it('creates an ordered policy under the union, confirms it and verifies submission with the owner', async () => {
  const { session, proposal, policy, send, proposer, draft, calls, headers } = scenario();
  const confirmation = await draft();
  expect(policy.status).toBe('DRAFT');
  expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toEqual({
    organizationId: buyer,
    steps,
  });
  const submission = form(session, confirmation);
  await expect(proposer.submit(session, submission)).resolves.toEqual({
    kind: 'PENDING_PLATFORM_APPROVAL',
    id,
    version: 2,
  });
  expect(policy.status).toBe('PENDING_PLATFORM_APPROVAL');
  expect(calls()).toEqual([
    ['POST', policies],
    ['GET', detail],
    ['GET', detail],
    ['POST', detail + '/submit'],
    ['GET', detail],
  ]);
  for (const [i, [, init]] of send.mock.calls.entries()) {
    expect(init).toMatchObject({ redirect: 'manual', cache: 'no-store' });
    expect(headers(i).get('authorization') === 'Bearer ' + session.accessToken).toBe(true);
    expect(headers(i).get('x-organization-id')).toBe(union);
    expect(headers(i).get('x-correlation-id')).toBeTruthy();
    expect(headers(i).has('idempotency-key')).toBe(init?.method === 'POST');
  }
  expect(headers(0).get('idempotency-key')).toBe(proposal.get('submission'));
  expect(headers(3).get('idempotency-key')).not.toBe(proposal.get('submission'));
  expect(confirmationFields(confirmation)).toEqual({
    id,
    version: 1,
    terms: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    createdAt: policy.createdAt,
    submissionId: headers(3).get('idempotency-key'),
    exp: expect.any(Number),
  });
  await expect(proposer.submit(session, submission)).resolves.toEqual(unavailable);
  expect(calls().slice(5)).toEqual([['GET', detail]]);
});

it('keeps identical terms on distinct policies unlinkable in the readable confirmation', async () => {
  const { session, proposer, draft, policy, send } = scenario();
  const first = confirmationFields(await draft());
  send
    .mockResolvedValueOnce(Response.json({ id: otherId, version: 1 }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ ...policy, id: otherId }));
  const second = await proposer.create(session, form(session));
  if (second.kind !== 'DRAFT') throw new Error('Expected a second verified draft');
  expect(confirmationFields(second.confirmation)['terms']).not.toBe(first['terms']);
});

it.each([
  ['different union', { authorOrganizationId: 'ORG-OTHER' }],
  ['different buyer', { organizationId: 'ORG-OTHER' }],
  ['different id', { id: otherId }],
  ['superseded version', { version: 2 }],
  ['replacement', { createdAt: '2026-01-01T10:01:00.000Z' }],
  ['different workflow', { workflowKey: 'other' }],
  ['closed draft', { status: 'REJECTED' }],
  [
    'changed authority',
    { steps: steps.map((s, i) => ({ ...s, stepOrder: i + 1, authorityOrganizationId: union })) },
  ],
  [
    'changed label',
    { steps: steps.map((s, i) => ({ ...s, stepOrder: i + 1, label: s.label + ' ' })) },
  ],
  [
    'changed amount',
    {
      steps: [
        { ...step, stepOrder: 1, minAmountMinor: '1' },
        { ...steps[1], stepOrder: 2 },
      ],
    },
  ],
  ['reordered steps', { steps: steps.map((s, i) => ({ ...s, stepOrder: 2 - i })) }],
])('refuses %s after confirmation without sending a mutation', async (_, change) => {
  const { session, proposer, draft, calls, policy } = scenario();
  const submission = form(session, await draft());
  Object.assign(policy, change);
  const before = structuredClone(policy);
  await expect(proposer.submit(session, submission)).resolves.toEqual(unavailable);
  expect(calls().slice(2)).toEqual([['GET', detail]]);
  expect(policy).toEqual(before);
});

it('blocks replay by another union, actor or login before reading the draft', async () => {
  const { session, proposer, draft, send } = scenario();
  const confirmation = await draft();
  for (const actor of [
    member('ORG-FOREIGN'),
    member(union, undefined, { rasta_uid: 'USR-OTHER' }),
    { ...session, csrfToken: 'other-login' },
    { ...session, subject: 'other-subject' },
  ]) {
    await expect(proposer.submit(actor, form(actor, confirmation))).resolves.toEqual(unavailable);
  }
  expect(send).toHaveBeenCalledTimes(2);
});

it('requires current union authority on both commands', async () => {
  const { session, proposal, proposer, draft, send } = scenario();
  const submission = form(session, await draft());
  for (const actor of [
    member(union, ['ORGANIZATION_ADMIN']),
    member(union, ['UNION_ADMIN', 'AUDITOR']),
    member(union, ['UNION_ADMIN', 'SUPPLIER']),
    member(union, undefined, { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
    member(union, undefined, { rasta_uid: null }),
    { ...session, accessTokenExpiresAt: 0 },
    { ...session, organizationId: null },
    { ...session, organizationId: 'ORG-FOREIGN' },
  ]) {
    await expect(proposer.create(actor, proposal)).resolves.toEqual(unavailable);
    await expect(proposer.submit(actor, submission)).resolves.toEqual(unavailable);
  }
  expect(send).toHaveBeenCalledTimes(2);
});

it('rejects forged, duplicate or unconfirmed forms and off-scope creation keys before any call', async () => {
  const { session, proposer, draft, send } = scenario();
  const confirmation = await draft();
  for (const key of ['csrf', 'context', 'organizationId', 'submission', 'steps']) {
    const proposal = form(session);
    proposal.set(key, key === 'submission' ? mintSubmissionId(member('ORG-FOREIGN')) : '!');
    await expect(proposer.create(session, proposal)).resolves.toEqual(unavailable);
  }
  for (const key of [
    'csrf',
    'context',
    'confirmed',
    'confirmation',
    'id',
    'expectedVersion',
    'organizationId',
  ]) {
    const submission = form(session, confirmation);
    submission.set(key, key === 'confirmation' ? confirmation + 'x' : '!');
    await expect(proposer.submit(session, submission)).resolves.toEqual(unavailable);
  }
  const duplicate = form(session, confirmation);
  duplicate.append('confirmation', confirmation);
  await expect(proposer.submit(session, duplicate)).resolves.toEqual(unavailable);
  expect(send).toHaveBeenCalledTimes(2);
});

it('refuses invalid roles, bounds, monetary representations and extra fields locally', async () => {
  const { session, proposal, proposer, send } = scenario();
  for (const invalid of [
    [],
    Array(21).fill(step),
    ...[
      { role: 'AUDITOR' },
      { role: 'SYSTEM_ADMIN' },
      { role: 'UNKNOWN' },
      { label: ' ' },
      { stepOrder: 1 },
      { minAmountMinor: 3 },
      { minAmountMinor: '0' },
      { minAmountMinor: '1.0' },
      { minAmountMinor: step.maxAmountMinor },
      { maxAmountMinor: '1' },
      { maxAmountMinor: '9223372036854775808' },
    ].map((change) => [{ ...step, ...change }]),
  ]) {
    proposal.set('steps', JSON.stringify(invalid));
    await expect(proposer.create(session, proposal)).resolves.toEqual(unavailable);
  }
  expect(send).not.toHaveBeenCalled();
});

it.each([
  ['signed confirmation', 3600, 360],
  ['access token', 30, 60],
] as const)('does not submit when the %s expires during the read', async (_, lifetime, elapsed) => {
  jest.useFakeTimers();
  const { session, proposer, draft, send, policy } = scenario();
  const expiring = { ...session, accessTokenExpiresAt: session.issuedAt + lifetime };
  const submission = form(expiring, await draft());
  send.mockImplementationOnce(async () => {
    jest.advanceTimersByTime(elapsed * 1000);
    return Response.json(policy);
  });
  await expect(proposer.submit(expiring, submission)).resolves.toEqual(unavailable);
  expect(send).toHaveBeenCalledTimes(3);
});

it('does not issue a confirmation for an unexpected receipt or a draft outside the union', async () => {
  const { session, proposal, proposer, send, policy } = scenario();
  send.mockResolvedValueOnce(Response.json({ id, version: 1 }));
  await expect(proposer.create(session, proposal)).resolves.toEqual(unknownOutcome);
  expect(send).toHaveBeenCalledTimes(1);
  policy.authorOrganizationId = 'ORG-FOREIGN';
  await expect(proposer.create(session, proposal)).resolves.toEqual(unknownOutcome);
  expect(send).toHaveBeenCalledTimes(3);
});

it('honours an optimistic conflict between the read and submit without rebasing or retrying', async () => {
  const { session, proposer, draft, send, policy } = scenario();
  const submission = form(session, await draft());
  send
    .mockResolvedValueOnce(Response.json(policy))
    .mockResolvedValueOnce(
      Response.json({ code: 'OPTIMISTIC_LOCK_FAILED', message: step.label }, { status: 409 }),
    );
  await expect(proposer.submit(session, submission)).resolves.toEqual(unavailable);
  expect(send).toHaveBeenCalledTimes(4);
  expect(send.mock.calls[3]?.[1]?.body).toBe(JSON.stringify({ expectedVersion: 1 }));
  expect(policy.status).toBe('DRAFT');
});

it('reuses the signed key on explicit retry after an uncertain submission', async () => {
  const { session, proposer, draft, send, headers, policy } = scenario();
  const submission = form(session, await draft());
  send.mockResolvedValueOnce(Response.json(policy)).mockRejectedValueOnce(new Error(step.label));
  await expect(proposer.submit(session, submission)).resolves.toEqual(unknownOutcome);
  await expect(proposer.submit(session, submission)).resolves.toEqual({
    kind: 'PENDING_PLATFORM_APPROVAL',
    id,
    version: 2,
  });
  expect(headers(5).get('idempotency-key')).toBe(headers(3).get('idempotency-key'));
});

it.each([
  ['different policy', { id: otherId, version: 2 }, 200],
  ['wrong version', { id, version: 1 }, 200],
  ['wrong status', { id, version: 2 }, 201],
  ['unverified transition', { id, version: 2 }, 200],
  ['undocumented receipt fields', { id, version: 2, label: step.label }, 200],
])('does not claim submission for %s', async (_, result, status) => {
  const { session, proposer, draft, send, policy } = scenario();
  const submission = form(session, await draft());
  send
    .mockResolvedValueOnce(Response.json(policy))
    .mockResolvedValueOnce(Response.json(result, { status }));
  await expect(proposer.submit(session, submission)).resolves.toEqual(unknownOutcome);
});

it('requires an isolated injection, the RFQ profile and a test runtime', async () => {
  const { session, proposal, proposer, send, draft } = scenario();
  const submission = form(session, await draft());
  const network = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected network'));
  await expect(policyProposer().create(session, proposal)).resolves.toEqual(unavailable);
  await expect(policyProposer().submit(session, submission)).resolves.toEqual(unavailable);
  process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
  await expect(proposer.create(session, proposal)).resolves.toEqual(unavailable);
  await expect(proposer.submit(session, submission)).resolves.toEqual(unavailable);
  process.env.RASTA_PROVINCE_PROFILE = rfqProfile;
  jest.replaceProperty(process.env, 'NODE_ENV', 'production');
  await expect(proposer.create(session, proposal)).resolves.toEqual(unavailable);
  await expect(proposer.submit(session, submission)).resolves.toEqual(unavailable);
  await expect(policyProposer(send).create(session, proposal)).resolves.toEqual(unavailable);
  await expect(policyProposer(send).submit(session, submission)).resolves.toEqual(unavailable);
  expect(send).toHaveBeenCalledTimes(2);
  expect(network).not.toHaveBeenCalled();
});
