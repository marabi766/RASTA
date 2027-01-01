/**
 * @jest-environment node
 */
import { actingAccessToken } from '@/test/session-token';

import type { WebSession } from './session';
import { approveQualification, rejectQualification } from './supplier-commands';
import { lookupQualificationDecision } from './supplier-decision-receipt';
import { SUPPLIER_WRITE_PURPOSE, supplierWriteScope } from './supplier-unresolved';
import {
  readUnresolved,
  releaseToken,
  releaseUnresolved,
  requestDigest,
  reserveUnresolved,
  settleUnresolved,
  useUnresolvedStore,
  type UnresolvedAttempt,
} from './unresolved-request';
import { memoryUnresolvedStore } from './unresolved-request-store';

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'synthetic-key-for-private-decision-tests',
});

const reviewer = (
  roles = ['UNION_ADMIN'],
  claims: Record<string, unknown> = {},
  organizationId = 'ORG-A',
): WebSession => ({
  subject: 'reviewer',
  username: 'test',
  organizationId,
  accessToken: actingAccessToken(organizationId, roles, {
    sub: 'reviewer',
    rasta_uid: 'USR_ORIGINAL',
    ...claims,
  }),
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'test-refresh',
  csrfToken: 'test-login',
  issuedAt: 1_900_000_000,
});
const session = reviewer();
const target = {
  supplierId: 'SUP_1',
  qualificationId: 'QUA_1',
  supplierOrganizationId: 'ORG-SUP',
  capability: 'GOODS_SUPPLY',
} as const;
const { supplierId, qualificationId, supplierOrganizationId, capability } = target;
const scope = supplierWriteScope(supplierId);
const path = `http://gateway.test:3000/v1/suppliers/${supplierId}/qualifications/${qualificationId}`;
const approval = { note: 'یادداشت خصوصی' };
const rejection = { ...approval, reason: 'علت خصوصی رد درخواست' };
const receipt = {
  id: qualificationId,
  supplierId,
  capability,
  state: 'APPROVED',
  decidedAt: '2026-10-23T08:00:00.000Z',
  supplierStatus: 'ACTIVE',
  current: true,
};
const directApproval = {
  id: qualificationId,
  state: 'APPROVED',
  decidedAt: receipt.decidedAt,
  decidedBy: 'USR_ORIGINAL',
  rejectionReason: null,
  decisionNote: approval.note,
};
const directRejection = {
  ...directApproval,
  state: 'REJECTED',
  rejectionReason: rejection.reason,
};
const unavailable = { kind: 'UNAVAILABLE' };
const problem = (code: string) => ({
  code,
  message: 'private',
  correlationId: 'upstream-only',
  timestamp: receipt.decidedAt,
});

beforeEach(() => useUnresolvedStore(memoryUnresolvedStore()));
afterEach(() => {
  useUnresolvedStore();
  jest.restoreAllMocks();
});

function reserve(command = 'APPROVE_QUALIFICATION', body: unknown = approval) {
  return reserveUnresolved(session, scope, {
    key: 'form-key',
    digest: requestDigest(session, SUPPLIER_WRITE_PURPOSE, {
      command,
      supplierId,
      qualificationId,
      body,
    }),
    ref: null,
    issuedAt: Date.now(),
    deadline: null,
    windowMs: null,
  });
}

async function begin(command?: string, body?: unknown): Promise<UnresolvedAttempt> {
  const reservation = await reserve(command, body);
  if (reservation.kind !== 'RESERVED') throw new Error(reservation.kind);
  return reservation.attempt;
}

function gateway(status: number, answer: unknown, headers: Record<string, string> = {}) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (!status) throw new TypeError('connection lost');
    return new Response(JSON.stringify(answer), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  };
  return { calls, impl };
}

async function loseDecision(verb: 'approve' | 'reject' = 'approve', write = gateway(0, null)) {
  const body = verb === 'approve' ? approval : rejection;
  const attempt = await begin(
    verb === 'approve' ? 'APPROVE_QUALIFICATION' : 'REJECT_QUALIFICATION',
    body,
  );
  const result =
    verb === 'approve'
      ? await approveQualification(session, supplierId, qualificationId, approval, write.impl)
      : await rejectQualification(session, supplierId, qualificationId, rejection, write.impl);
  expect(result.kind).toBe('UNKNOWN_OUTCOME');
  expect(write.calls).toHaveLength(1);
  expect(write.calls[0]).toMatchObject({
    url: `${path}/${verb}`,
    init: { method: 'POST', body: JSON.stringify(body) },
  });
  const headers = new Headers(write.calls[0]!.init?.headers);
  expect(headers.has('idempotency-key')).toBe(false);
  expect(result.correlationId).toBe(headers.get('x-correlation-id'));
  if (!result.recoveryToken) throw new Error('Missing decision reference');
  expect(await settleUnresolved(attempt, 'UNRESOLVED')).toBe(true);
  return { token: result.recoveryToken, correlationId: result.correlationId };
}

it.each([
  ['approve', 'a lost response', 0, null],
  ['reject', 'a lost response', 0, null],
  ['approve', 'a lookup receipt in the write response', 200, receipt],
  ['approve', 'a reviewer mismatch', 200, { ...directApproval, decidedBy: 'USR_OTHER' }],
  ['reject', 'a missing timestamp', 200, { ...directRejection, decidedAt: null }],
  ['reject', 'a reason mismatch', 200, { ...directRejection, rejectionReason: 'علت دیگری' }],
] as const)(
  'recovers the original %s decision after %s without replay or release',
  async (verb, _, status, response) => {
    const { token, correlationId } = await loseDecision(verb, gateway(status, response));
    const held = await readUnresolved(session, scope);
    if (held.kind !== 'PENDING') throw new Error(held.kind);
    const state = verb === 'approve' ? 'APPROVED' : 'REJECTED';
    expect(JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString())).toEqual({
      holdId: held.request.id,
      supplierId,
      qualificationId,
      state,
      correlationId,
      exp: expect.any(Number),
    });

    for (const supplierStatus of ['ACTIVE', 'SUSPENDED']) {
      const answer = {
        ...receipt,
        state,
        supplierStatus,
        current: state === 'APPROVED' && supplierStatus === 'ACTIVE',
      };
      const read = gateway(200, answer);
      expect(await lookupQualificationDecision(session, target, token, read.impl)).toEqual({
        kind: 'FOUND',
        receipt: answer,
      });
      expect(read.calls).toHaveLength(1);
      expect(read.calls[0]).toMatchObject({
        url: `${path}/decision/lookup`,
        init: { method: 'POST', cache: 'no-store', redirect: 'manual' },
      });
      const { init } = read.calls[0]!;
      expect(JSON.parse(String(init?.body))).toEqual({ supplierOrganizationId, correlationId });
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${session.accessToken}`);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      expect(headers.get('x-correlation-id')).toEqual(expect.any(String));
      expect(headers.get('x-correlation-id')).not.toBe(correlationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
    expect(await readUnresolved(session, scope)).toEqual({ ...held, now: expect.any(Number) });
    const retry =
      verb === 'approve' ? await reserve() : await reserve('REJECT_QUALIFICATION', rejection);
    expect(retry).toEqual({
      kind: 'HELD',
      reason: 'RECONCILE_ONLY',
      request: held.request,
    });
  },
);

it('allows a refreshed reviewer and refuses changed reviewers, logins, tenants and lost authority before sending', async () => {
  const { token } = await loseDecision();
  const read = gateway(200, receipt);
  for (const caller of [
    reviewer(undefined, { rasta_uid: 'USR_OTHER' }),
    reviewer(undefined, { rasta_uid: undefined }),
    { ...session, subject: 'someone-else' },
    { ...session, csrfToken: 'new-login' },
    reviewer(undefined, {}, 'ORG-B'),
    { ...session, organizationId: 'ORG-B' },
    reviewer(['SUPPLIER']),
    reviewer(['UNION_ADMIN', 'AUDITOR']),
    reviewer(undefined, { org_ids: ['ORG-A', supplierOrganizationId] }),
  ]) {
    expect(await lookupQualificationDecision(caller, target, token, read.impl)).toEqual(
      unavailable,
    );
  }
  expect(read.calls).toHaveLength(0);
  const refreshed = reviewer(['OPERATOR'], { realm_access: { roles: ['SYSTEM_ADMIN'] } });
  expect(await lookupQualificationDecision(refreshed, target, token, read.impl)).toEqual({
    kind: 'FOUND',
    receipt,
  });
  expect(new Headers(read.calls[0]!.init?.headers).get('authorization')).toBe(
    `Bearer ${refreshed.accessToken}`,
  );
});

it('refuses sibling targets, own cases, malformed tenants and invalid or expired references locally', async () => {
  const { token, correlationId } = await loseDecision();
  const read = gateway(200, receipt);
  for (const change of [
    { supplierId: 'SUP_2' },
    { qualificationId: 'QUA_2' },
    { supplierOrganizationId: 'ORG-A' },
    { supplierOrganizationId: '../ORG-SUP' },
  ]) {
    expect(
      await lookupQualificationDecision(session, { ...target, ...change }, token, read.impl),
    ).toEqual(unavailable);
  }
  for (const invalid of [null, correlationId, token + 'x']) {
    expect(await lookupQualificationDecision(session, target, invalid, read.impl)).toEqual(
      unavailable,
    );
  }
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
  expect(await lookupQualificationDecision(session, target, token, read.impl)).toEqual(unavailable);
  expect(read.calls).toHaveLength(0);
});

it('cannot switch the acting tenant by naming a foreign supplier organization', async () => {
  const { token, correlationId } = await loseDecision();
  const foreign = { ...target, supplierOrganizationId: 'ORG-OTHER' };
  const read = gateway(404, problem('NOT_FOUND'));
  expect(await lookupQualificationDecision(session, foreign, token, read.impl)).toEqual(
    unavailable,
  );
  expect(read.calls).toHaveLength(1);
  const { init } = read.calls[0]!;
  expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG-A');
  expect(JSON.parse(String(init?.body))).toEqual({
    supplierOrganizationId: foreign.supplierOrganizationId,
    correlationId,
  });
});

it.each([
  [200, { ...receipt, id: 'QUA_2' }],
  [200, { ...receipt, supplierId: 'SUP_2' }],
  [200, { ...receipt, state: 'REJECTED', current: false }],
  [200, { ...receipt, capability: 'WORKSHOP_SERVICE' }],
  [200, { ...receipt, supplierStatus: 'SUSPENDED' }],
  [200, { ...receipt, current: false }],
  [200, { ...receipt, decidedAt: 'invalid' }],
  [200, { ...receipt, note: approval.note }],
  [403, problem('FORBIDDEN')],
  [404, problem('NOT_FOUND')],
  [503, {}],
  [0, null],
] as const)('keeps an unverifiable answer unavailable and private #%#', async (status, data) => {
  const { token } = await loseDecision();
  const before = await readUnresolved(session, scope);
  const read = gateway(status, data);
  expect(await lookupQualificationDecision(session, target, token, read.impl)).toEqual(unavailable);
  expect(read.calls).toHaveLength(1);
  expect(await readUnresolved(session, scope)).toEqual({ ...before, now: expect.any(Number) });
});

it('discards a late receipt if a new hold replaces the original during lookup', async () => {
  const { token } = await loseDecision();
  const held = await readUnresolved(session, scope);
  if (held.kind !== 'PENDING') throw new Error(held.kind);
  const release = releaseToken(session, scope, held.request);
  const read = gateway(200, receipt);
  const late: typeof fetch = async (url, init) => {
    await releaseUnresolved(session, scope, release);
    await settleUnresolved(await begin(), 'UNRESOLVED');
    return read.impl(url, init);
  };
  expect(await lookupQualificationDecision(session, target, token, late)).toEqual(unavailable);
  expect(await lookupQualificationDecision(session, target, token, read.impl)).toEqual(unavailable);
  expect(read.calls).toHaveLength(1);
});

it('uses the sent correlation even on a conflict and waits for the runner to mark the write unresolved', async () => {
  const attempt = await begin();
  const write = gateway(409, problem('CONFLICT'), { 'retry-after': '5' });
  const result = await approveQualification(
    session,
    supplierId,
    qualificationId,
    approval,
    write.impl,
  );
  expect(result.kind).toBe('IN_PROGRESS');
  const read = gateway(200, receipt);
  expect(
    await lookupQualificationDecision(session, target, result.recoveryToken, read.impl),
  ).toEqual(unavailable);
  expect(read.calls).toHaveLength(0);
  await settleUnresolved(attempt, 'UNRESOLVED');
  expect(
    await lookupQualificationDecision(session, target, result.recoveryToken, read.impl),
  ).toEqual({ kind: 'FOUND', receipt });
  const correlationId = new Headers(write.calls[0]!.init?.headers).get('x-correlation-id');
  expect(JSON.parse(String(read.calls[0]!.init?.body))).toEqual({
    supplierOrganizationId,
    correlationId,
  });
});

it('cannot confirm a decision using only the login subject without a platform identity', async () => {
  const subjectOnly = reviewer(undefined, { rasta_uid: undefined });
  const write = gateway(200, { ...directApproval, decidedBy: subjectOnly.subject });
  expect(
    await approveQualification(subjectOnly, supplierId, qualificationId, approval, write.impl),
  ).toEqual({ kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) });
  expect(write.calls).toHaveLength(1);
});

it('confirms the reserved rejection without returning its private reason or note', async () => {
  await begin('REJECT_QUALIFICATION', rejection);
  const write = gateway(200, directRejection);
  expect(
    await rejectQualification(session, supplierId, qualificationId, rejection, write.impl),
  ).toEqual({ kind: 'CREATED', data: { id: qualificationId }, correlationId: expect.any(String) });
  expect(write.calls).toHaveLength(1);
});

it.each([
  [201, directApproval, 'CREATED'],
  [403, problem('FORBIDDEN'), 'FORBIDDEN'],
] as const)('does not issue recovery on %s', async (status, answer, kind) => {
  await begin();
  const result = await approveQualification(
    session,
    supplierId,
    qualificationId,
    approval,
    gateway(status, answer).impl,
  );
  expect(result).toEqual({
    kind,
    correlationId: expect.any(String),
    ...(kind === 'CREATED' ? { data: { id: qualificationId } } : {}),
  });
});

it('does not issue a reference for an unrelated reservation sharing the supplier slot', async () => {
  await begin('APPROVE_QUALIFICATION', { note: 'متن دیگر' });
  const result = await approveQualification(
    session,
    supplierId,
    qualificationId,
    approval,
    gateway(504, {}).impl,
  );
  expect(result).toEqual({ kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) });
});
