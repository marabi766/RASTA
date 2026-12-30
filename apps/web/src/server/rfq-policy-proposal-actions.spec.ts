/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { pageContext } from './page-context';
import { submitRfqPolicyDraft, submitRfqPolicyProposal } from './rfq-policy-proposal-actions';
import { policyProposer } from './rfq-policy-proposer-transport';
import { sealSession, SESSION_COOKIE, type WebSession } from './session';
import { NO_ORGANIZATION, REFRESH_UNAVAILABLE, SESSION_STATE_HEADER } from './session-state';
import { mintSubmissionId } from './submission';

let cookie: string | undefined;
let forwarded: Headers;
jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === SESSION_COOKIE && cookie ? { value: cookie } : undefined),
  }),
  headers: async () => forwarded,
}));

// Inject only the isolated gateway. Both commands and the session reader run unchanged.
jest.mock('./rfq-policy-proposer-transport', () => ({ policyProposer: jest.fn() }));
const runtime = jest.requireActual<typeof import('./rfq-policy-proposer-transport')>(
  './rfq-policy-proposer-transport',
);
const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const secret = randomBytes(32).toString('base64url');
const origin = 'http://gateway.test:3000';
const policies = origin + '/v1/purchase-order-policies';
const id = 'POP_01J5VYX48SHT98YGRH9D9NMNXJ';
const detail = policies + '/' + id;
const union = 'ORG-UNION';
const buyer = 'ORG-BUYER';
const step = {
  authorityOrganizationId: buyer,
  role: 'ORGANIZATION_ADMIN',
  label: 'بررسی محرمانه خرید',
  minAmountMinor: '9007199254740993',
  maxAmountMinor: '9007199254740995',
};
const draft = {
  id,
  authorOrganizationId: union,
  organizationId: buyer,
  workflowKey: 'procurement.purchase_order',
  status: 'DRAFT',
  version: 1,
  steps: [{ ...step, stepOrder: 1 }],
  createdAt: '2026-01-01T10:00:00.000Z',
  submittedAt: null,
  decidedAt: null,
  rejectionReason: null,
};
const pending = {
  ...draft,
  status: 'PENDING_PLATFORM_APPROVAL',
  version: 2,
  submittedAt: '2026-01-01T11:00:00.000Z',
};
const unavailable = { kind: 'UNAVAILABLE' };
let proposer: WebSession;

function member(
  organizationId = union,
  roles = ['UNION_ADMIN'],
  claims: Record<string, unknown> = {},
): WebSession {
  const issuedAt = Math.floor(Date.now() / 1000);
  return {
    subject: 'subject',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles, {
      sub: 'subject',
      rasta_uid: 'USR-PROPOSER',
      ...claims,
    }),
    accessTokenExpiresAt: issuedAt + 3600,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt,
  };
}

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: origin,
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: secret,
    RASTA_PROVINCE_PROFILE: rfqProfile,
    WEB_PROCUREMENT_DEMAND_ROLES: 'ORGANIZATION_ADMIN,PROCUREMENT_USER',
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'ORGANIZATION_ADMIN',
  });
  forwarded = new Headers();
  proposer = member();
  cookie = sealSession(proposer, secret);
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network'));
  jest.mocked(policyProposer).mockReturnValue(runtime.policyProposer(gateway));
});

afterEach(() => {
  const networkCalls = jest.mocked(globalThis.fetch).mock.calls.length;
  jest.restoreAllMocks();
  jest.resetAllMocks();
  expect(networkCalls).toBe(0);
});

function form(session: WebSession, confirmation?: string): FormData {
  const data = new FormData();
  data.set('csrf', session.csrfToken);
  data.set('context', pageContext(session));
  if (confirmation === undefined) {
    data.set('submission', mintSubmissionId(session));
    data.set('organizationId', buyer);
    data.set('steps', JSON.stringify([step]));
  } else {
    data.set('confirmation', confirmation);
    data.set('confirmed', 'yes');
  }
  return data;
}

async function createDraft(proposal = form(proposer)): Promise<string> {
  gateway
    .mockResolvedValueOnce(Response.json({ id, version: 1 }, { status: 201 }))
    .mockResolvedValueOnce(Response.json(draft));
  const result = await submitRfqPolicyDraft(proposal);
  expect(result).toEqual({ kind: 'DRAFT', id, version: 1, confirmation: expect.any(String) });
  if (result.kind !== 'DRAFT') throw new Error('Expected a verified draft');
  return result.confirmation;
}

it('creates one draft and submits only its pinned version for platform approval', async () => {
  const proposal = form(proposer);
  const submission = form(proposer, await createDraft(proposal));
  gateway
    .mockResolvedValueOnce(Response.json(draft))
    .mockResolvedValueOnce(Response.json({ id, version: 2 }))
    .mockResolvedValueOnce(Response.json(pending));
  await expect(submitRfqPolicyProposal(submission)).resolves.toEqual({
    kind: 'PENDING_PLATFORM_APPROVAL',
    id,
    version: 2,
  });
  expect(gateway.mock.calls.map(([url, init]) => [init?.method, String(url)])).toEqual([
    ['POST', policies],
    ['GET', detail],
    ['GET', detail],
    ['POST', detail + '/submit'],
    ['GET', detail],
  ]);
  const headers = gateway.mock.calls.map(([, init]) => new Headers(init?.headers));
  for (const header of headers) {
    expect(header.get('authorization') === 'Bearer ' + proposer.accessToken).toBe(true);
    expect(header.get('x-organization-id')).toBe(union);
    expect(header.get('x-correlation-id')).toBeTruthy();
  }
  expect(headers[0]?.get('idempotency-key')).toBe(proposal.get('submission'));
  expect(headers[3]?.get('idempotency-key')).toBeTruthy();
  expect(headers[3]?.get('idempotency-key')).not.toBe(proposal.get('submission'));
  expect(JSON.parse(String(gateway.mock.calls[0]?.[1]?.body))).toEqual({
    organizationId: buyer,
    steps: [step],
  });
  expect(gateway.mock.calls[3]?.[1]?.body).toBe(JSON.stringify({ expectedVersion: 1 }));
});

it.each([
  ['advanced version', { ...draft, version: 2 }],
  [
    'changed threshold',
    { ...draft, steps: [{ ...step, stepOrder: 1, minAmountMinor: '9007199254740994' }] },
  ],
  ['different author', { ...draft, authorOrganizationId: 'ORG-OTHER' }],
  ['already submitted', pending],
] as const)('only reads the draft on %s', async (_reason, current) => {
  const submission = form(proposer, await createDraft());
  gateway.mockClear().mockResolvedValueOnce(Response.json(current));
  await expect(submitRfqPolicyProposal(submission)).resolves.toEqual(unavailable);
  expect(gateway.mock.calls.map(([url, init]) => [init?.method, String(url)])).toEqual([
    ['GET', detail],
  ]);
});

it('keeps an acknowledged submission uncertain until the owner confirms the transition', async () => {
  const submission = form(proposer, await createDraft());
  gateway
    .mockResolvedValueOnce(Response.json(draft))
    .mockResolvedValueOnce(Response.json({ id, version: 2 }))
    .mockResolvedValueOnce(Response.json(draft));
  await expect(submitRfqPolicyProposal(submission)).resolves.toEqual({ kind: 'UNKNOWN_OUTCOME' });
  expect(gateway).toHaveBeenCalledTimes(5);
});

it.each([
  ['buyer', () => member(union, ['ORGANIZATION_ADMIN'])],
  ['auditor', () => member(union, ['UNION_ADMIN', 'AUDITOR'])],
  ['supplier', () => member(union, ['UNION_ADMIN', 'SUPPLIER'])],
  ['platform admin', () => member(union, undefined, { realm_access: { roles: ['SYSTEM_ADMIN'] } })],
  ['unidentified actor', () => member(union, undefined, { rasta_uid: null })],
] as const)('refuses both commands for a current %s', async (_label, session) => {
  const confirmation = await createDraft();
  gateway.mockClear();
  const current = session();
  cookie = sealSession(current, secret);
  await expect(submitRfqPolicyDraft(form(current))).resolves.toEqual(unavailable);
  await expect(submitRfqPolicyProposal(form(current, confirmation))).resolves.toEqual(unavailable);
  expect(gateway).not.toHaveBeenCalled();
});

it('binds confirmation to the union, actor and login even with valid context and CSRF', async () => {
  const confirmation = await createDraft();
  gateway.mockClear();
  for (const current of [
    member('ORG-OTHER'),
    member(union, undefined, { rasta_uid: 'USR-OTHER' }),
    { ...proposer, csrfToken: 'new-login' },
  ]) {
    cookie = sealSession(current, secret);
    await expect(submitRfqPolicyProposal(form(current, confirmation))).resolves.toEqual(
      unavailable,
    );
  }
  expect(gateway).not.toHaveBeenCalled();
});

it('refuses expired or mismatched session cookies before reading a verified draft', async () => {
  const submission = form(proposer, await createDraft());
  gateway.mockClear();
  for (const session of [
    { ...proposer, accessTokenExpiresAt: proposer.issuedAt },
    { ...proposer, organizationId: 'ORG-OTHER' },
  ]) {
    cookie = sealSession(session, secret);
    await expect(submitRfqPolicyProposal(submission)).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
  }
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  [null, 'NO_SESSION'],
  [REFRESH_UNAVAILABLE, 'SESSION_UNAVAILABLE'],
  [NO_ORGANIZATION, 'NO_ORGANIZATION'],
] as const)(
  'preserves the session refusal when the middleware state is %s',
  async (state, reason) => {
    const submission = form(proposer, await createDraft());
    gateway.mockClear();
    cookie = undefined;
    if (state) forwarded.set(SESSION_STATE_HEADER, state);
    const refusal = { kind: 'REFUSED', reason };
    await expect(submitRfqPolicyDraft(form(proposer))).resolves.toEqual(refusal);
    await expect(submitRfqPolicyProposal(submission)).resolves.toEqual(refusal);
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('rejects malformed, forged or ambiguous form data before any dispatch', async () => {
  const confirmation = await createDraft();
  gateway.mockClear();
  const forged = form(proposer);
  forged.set('csrf', 'wrong');
  await expect(submitRfqPolicyDraft(forged)).resolves.toEqual(unavailable);
  const staleContext = form(proposer, confirmation);
  staleContext.set('context', pageContext(member('ORG-OTHER')));
  await expect(submitRfqPolicyProposal(staleContext)).resolves.toEqual(unavailable);
  const withoutCsrf = form(proposer, confirmation);
  withoutCsrf.delete('csrf');
  await expect(submitRfqPolicyProposal(withoutCsrf)).resolves.toEqual(unavailable);
  const duplicate = form(proposer, confirmation);
  duplicate.append('confirmation', confirmation);
  await expect(submitRfqPolicyProposal(duplicate)).resolves.toEqual(unavailable);
  const override = form(proposer, confirmation);
  override.set('expectedVersion', '2');
  await expect(submitRfqPolicyProposal(override)).resolves.toEqual(unavailable);
  const malformed = {} as FormData;
  await expect(submitRfqPolicyDraft(malformed)).resolves.toEqual(unavailable);
  await expect(submitRfqPolicyProposal(malformed)).resolves.toEqual(unavailable);
  expect(gateway).not.toHaveBeenCalled();
});

it('leaves both production actions without a transport even for a verified draft', async () => {
  const proposal = form(proposer);
  const submission = form(proposer, await createDraft());
  gateway.mockClear();
  jest.mocked(policyProposer).mockClear().mockImplementation(runtime.policyProposer);
  jest.replaceProperty(process.env, 'NODE_ENV', 'production');
  await expect(submitRfqPolicyDraft(proposal)).resolves.toEqual(unavailable);
  await expect(submitRfqPolicyProposal(submission)).resolves.toEqual(unavailable);
  expect(jest.mocked(policyProposer).mock.calls).toEqual([[], []]);
  expect(gateway).not.toHaveBeenCalled();
});
