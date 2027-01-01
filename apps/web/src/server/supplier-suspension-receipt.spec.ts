/**
 * @jest-environment node
 */
import { z } from 'zod';

import { actingAccessToken } from '@/test/session-token';

import { open, type WebSession } from './session';
import {
  lookupSupplierSuspension,
  recoverSupplierSuspension,
  reinstateSupplier,
  suspendSupplier,
} from './supplier-commands';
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

// Keep the lookup index independent of the hold. Ignore Redis expiry so the
// adapter has to enforce the original deadline even with a stale entry.
const lookupEntries = new Map<string, string>();
const mockRedis = {
  on: jest.fn(),
  set: jest.fn(async (key: string, value: string) => {
    if (!lookupEntries.has(key)) lookupEntries.set(key, value);
  }),
  get: jest.fn(async (key: string) => lookupEntries.get(key) ?? null),
};
jest.mock('ioredis', () => jest.fn(() => mockRedis));
jest.mock('./env', () => {
  const actual = jest.requireActual<typeof import('./env')>('./env');
  return {
    ...actual,
    webServerEnv: () => ({ ...actual.webServerEnv(), WEB_REDIS_URL: 'redis://store.invalid' }),
  };
});

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'synthetic-key-for-private-suspension-tests',
});

const reviewerId = 'USR_ORIGINAL';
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
    rasta_uid: reviewerId,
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
  supplierOrganizationId: 'ORG-SUP',
  command: 'SUSPEND',
} as const;
const { supplierId, supplierOrganizationId } = target;
const scope = supplierWriteScope(supplierId);
const path = `http://gateway.test:3000/v1/suppliers/${supplierId}`;
const reason = 'دلیل خصوصی تعلیق';
const receipt = {
  supplierId,
  suspensionId: 'SSP_1',
  command: 'SUSPEND',
  occurredAt: '2026-10-23T08:00:00.000Z',
  supplierStatus: 'ACTIVE',
};
const opened = {
  id: receipt.suspensionId,
  suspendedAt: receipt.occurredAt,
  suspendedBy: reviewerId,
  reason,
  reinstatedAt: null,
  reinstatedBy: null,
  reinstatementNote: null,
  open: true,
};
const lifted = {
  ...opened,
  reinstatedAt: '2026-10-24T08:00:00.000Z',
  reinstatedBy: reviewerId,
  reinstatementNote: reason,
  open: false,
};
const unavailable = { kind: 'UNAVAILABLE' };
const lookupLifetimeMs = 30 * 60_000;
const problem = (code: string) => ({
  code,
  message: 'private',
  correlationId: 'upstream-only',
  timestamp: receipt.occurredAt,
});

beforeEach(() => {
  lookupEntries.clear();
  mockRedis.set.mockClear();
  mockRedis.get.mockClear();
  useUnresolvedStore(memoryUnresolvedStore(() => Date.now()));
});
afterEach(() => {
  useUnresolvedStore();
  jest.restoreAllMocks();
});

// Mirror the runner's reserved form independently of the adapter under test.
function reserve(changes: Record<string, unknown> = {}) {
  return reserveUnresolved(session, scope, {
    key: 'form-key',
    digest: requestDigest(session, SUPPLIER_WRITE_PURPOSE, {
      command: 'SUSPEND',
      supplierId,
      qualificationId: null,
      body: { reason },
      ...changes,
    }),
    ref: null,
    issuedAt: Date.now(),
    deadline: null,
    windowMs: null,
  });
}

async function begin(changes?: Record<string, unknown>): Promise<UnresolvedAttempt> {
  const reservation = await reserve(changes);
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

type Command = 'SUSPEND' | 'REINSTATE';

async function loseReply(
  command: Command = 'SUSPEND',
  latestSuspensionId: string | null = 'SSP_0',
  write = gateway(0, null),
) {
  const attempt = await begin({ command });
  const suspend = { reason, latestSuspensionId };
  const reinstate = { reason, suspensionId: receipt.suspensionId };
  const result =
    command === 'SUSPEND'
      ? await suspendSupplier(session, supplierId, suspend, write.impl)
      : await reinstateSupplier(session, supplierId, reinstate, write.impl);
  expect(result.kind).toBe('UNKNOWN_OUTCOME');
  expect(write.calls).toHaveLength(1);
  expect(write.calls[0]).toMatchObject({
    url: `${path}/${command.toLowerCase()}`,
    init: { method: 'POST', body: JSON.stringify(command === 'SUSPEND' ? suspend : reinstate) },
  });
  const headers = new Headers(write.calls[0]!.init?.headers);
  expect(headers.has('idempotency-key')).toBe(false);
  expect(result.correlationId).toBe(headers.get('x-correlation-id'));
  if (!result.recoveryToken) throw new Error('Missing suspension reference');
  expect(result).toEqual({
    kind: 'UNKNOWN_OUTCOME',
    correlationId: headers.get('x-correlation-id'),
    recoveryToken: expect.any(String),
  });
  expect(await settleUnresolved(attempt, 'UNRESOLVED')).toBe(true);
  return { token: result.recoveryToken, correlationId: result.correlationId, holdId: attempt.id };
}

it.each([
  ['SUSPEND', null],
  ['SUSPEND', 'SSP_0'],
  ['REINSTATE', 'SSP_1'],
] as const)(
  'recovers %s on %s from the hold alone, without renewing or replaying',
  async (command, baseline) => {
    const start = Math.floor(Date.now() / 1000) * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start + 731);
    const write = gateway(0, null);
    const { token, correlationId } = await loseReply(command, baseline, {
      calls: write.calls,
      impl: (url, init) => {
        clock.mockReturnValue(start + 5_000);
        return write.impl(url, init);
      },
    });
    const expiresAt = start + lookupLifetimeMs;
    expect(mockRedis.set).toHaveBeenCalledWith(
      expect.stringMatching(/^rasta:web:supplier-suspension-lookup:v1:[\w-]{43}$/),
      expect.any(String),
      'PXAT',
      expiresAt,
      'NX',
    );
    const [key, sealed] = mockRedis.set.mock.calls[0]!;
    expect(sealed).toMatch(/^[\w-]{1,512}$/);
    expect(
      open(
        sealed,
        requestDigest(session, 'supplier-suspension-lookup-record', { key }),
        z.unknown(),
      ),
    ).toEqual({ command, suspensionId: baseline, correlationId, expiresAt });
    clock.mockReturnValue(expiresAt - 1);
    const refreshed = reviewer(['OPERATOR'], { realm_access: { roles: ['SYSTEM_ADMIN'] } });
    const held = await readUnresolved(refreshed, scope);
    if (held.kind !== 'PENDING') throw new Error(held.kind);
    const id = held.request.id;
    expect(held.request.ref).toBeNull();
    const answer = {
      ...receipt,
      command,
      supplierStatus: command === 'SUSPEND' ? 'ACTIVE' : 'SUSPENDED',
    };
    const read = gateway(200, answer);
    const supplier = { supplierId, supplierOrganizationId };
    expect(await recoverSupplierSuspension(refreshed, supplier, id, read.impl)).toEqual({
      kind: 'FOUND',
      receipt: answer,
    });
    expect(read.calls[0]).toMatchObject({
      url: `${path}/suspensions/lookup`,
      init: { method: 'POST', cache: 'no-store', redirect: 'manual' },
    });
    const { init } = read.calls[0]!;
    expect(JSON.parse(String(init?.body))).toEqual({
      supplierOrganizationId,
      command,
      correlationId,
    });
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${refreshed.accessToken}`);
    expect(headers.get('x-organization-id')).toBe('ORG-A');
    expect(headers.has('idempotency-key')).toBe(false);
    expect(await readUnresolved(refreshed, scope)).toEqual(held);
    clock.mockReturnValue(expiresAt);
    expect(await recoverSupplierSuspension(refreshed, supplier, id, read.impl)).toEqual(
      unavailable,
    );
    expect(
      await lookupSupplierSuspension(refreshed, { ...target, command }, token, read.impl),
    ).toEqual(unavailable);
    expect(mockRedis.set).toHaveBeenCalledTimes(1);
    expect(read.calls).toHaveLength(1);
    expect(write.calls).toHaveLength(1);
  },
);

it.each([
  ['SUSPEND', null, 'ACTIVE', 'lost reply', undefined],
  ['SUSPEND', 'SSP_0', 'ACTIVE', 'lost reply', undefined],
  ['REINSTATE', 'SSP_1', 'SUSPENDED', 'lost reply', undefined],
  ['SUSPEND', null, 'ACTIVE', 'wrong reviewer', { ...opened, suspendedBy: 'USR_OTHER' }],
  ['SUSPEND', null, 'ACTIVE', 'wrong reason', { ...opened, reason: 'دلیل متفاوت' }],
  ['REINSTATE', 'SSP_1', 'SUSPENDED', 'wrong reviewer', { ...lifted, reinstatedBy: 'USR_OTHER' }],
  ['REINSTATE', 'SSP_1', 'SUSPENDED', 'wrong note', { ...lifted, reinstatementNote: 'متن متفاوت' }],
] as const)(
  'recovers the original %s on baseline %s after a later %s decision (%s), without replay or release',
  async (command, baseline, supplierStatus, _cause, episode) => {
    const write = episode
      ? gateway(200, {
          id: supplierId,
          status: command === 'SUSPEND' ? 'SUSPENDED' : 'ACTIVE',
          suspensions: [episode],
        })
      : undefined;
    const { token, correlationId } = await loseReply(command, baseline, write);
    const held = await readUnresolved(session, scope);
    if (held.kind !== 'PENDING') throw new Error(held.kind);
    expect(JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString())).toEqual({
      holdId: held.request.id,
      supplierId,
      suspensionId: baseline,
      command,
      correlationId,
      exp: expect.any(Number),
    });
    const answer = { ...receipt, command, supplierStatus };
    const read = gateway(200, answer);
    for (const attempt of [1, 2]) {
      expect(
        await lookupSupplierSuspension(session, { ...target, command }, token, read.impl),
      ).toEqual({
        kind: 'FOUND',
        receipt: answer,
      });
      expect(read.calls).toHaveLength(attempt);
      const call = read.calls[attempt - 1]!;
      expect(call).toMatchObject({
        url: `${path}/suspensions/lookup`,
        init: { method: 'POST', cache: 'no-store', redirect: 'manual' },
      });
      expect(JSON.parse(String(call.init?.body))).toEqual({
        supplierOrganizationId,
        command,
        correlationId,
      });
      const headers = new Headers(call.init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${session.accessToken}`);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      expect(headers.get('x-correlation-id')).toEqual(expect.any(String));
      expect(headers.get('x-correlation-id')).not.toBe(correlationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
    expect(await readUnresolved(session, scope)).toEqual({ ...held, now: expect.any(Number) });
    expect(await reserve({ command })).toEqual({
      kind: 'HELD',
      reason: 'RECONCILE_ONLY',
      request: held.request,
    });
  },
);

it('requires a receipt when a successful suspension reply already shows reinstatement', async () => {
  const write = gateway(200, {
    id: supplierId,
    status: 'ACTIVE',
    suspensions: [lifted],
  });
  const { token } = await loseReply('SUSPEND', null, write);
  const read = gateway(200, receipt);
  expect(await lookupSupplierSuspension(session, target, token, read.impl)).toEqual({
    kind: 'FOUND',
    receipt,
  });
  expect(read.calls.map(({ url }) => url)).toEqual([`${path}/suspensions/lookup`]);
});

it('rejects a newer episode in place of the original reinstatement', async () => {
  const command = 'REINSTATE';
  const { token, holdId } = await loseReply(command);
  const read = gateway(200, {
    ...receipt,
    command,
    suspensionId: 'SSP_2',
    supplierStatus: 'SUSPENDED',
  });
  expect(await lookupSupplierSuspension(session, { ...target, command }, token, read.impl)).toEqual(
    unavailable,
  );
  expect(read.calls).toHaveLength(1);
  expect(
    await recoverSupplierSuspension(session, { ...target, command }, holdId, read.impl),
  ).toEqual(unavailable);
  expect(read.calls).toHaveLength(2);
});

it('allows a refreshed reviewer and refuses changed reviewers, logins, tenants and lost authority before sending', async () => {
  const { token, holdId } = await loseReply();
  const read = gateway(200, receipt);
  for (const caller of [
    reviewer(undefined, { rasta_uid: 'USR_OTHER' }),
    reviewer(undefined, { rasta_uid: undefined }),
    { ...session, subject: 'someone-else' },
    { ...session, csrfToken: 'new-login' },
    { ...session, accessTokenExpiresAt: Math.floor(Date.now() / 1000) },
    reviewer(undefined, {}, 'ORG-B'),
    { ...session, organizationId: 'ORG-B' },
    reviewer(['SUPPLIER']),
    reviewer(['UNION_ADMIN', 'AUDITOR']),
    reviewer(undefined, { org_ids: ['ORG-A', supplierOrganizationId] }),
  ]) {
    expect(await lookupSupplierSuspension(caller, target, token, read.impl)).toEqual(unavailable);
    expect(await recoverSupplierSuspension(caller, target, holdId, read.impl)).toEqual(unavailable);
  }
  expect(read.calls).toHaveLength(0);
  const refreshed = reviewer(['OPERATOR'], { realm_access: { roles: ['SYSTEM_ADMIN'] } });
  expect(await lookupSupplierSuspension(refreshed, target, token, read.impl)).toEqual({
    kind: 'FOUND',
    receipt,
  });
  expect(new Headers(read.calls[0]!.init?.headers).get('authorization')).toBe(
    `Bearer ${refreshed.accessToken}`,
  );
});

it('refuses sibling targets, own cases, malformed tenants and invalid or expired references locally', async () => {
  const { token, correlationId, holdId } = await loseReply();
  const read = gateway(200, receipt);
  for (const change of [
    { supplierId: 'SUP_2' },
    { command: 'REINSTATE' as const },
    { latestSuspensionId: null },
    { suspensionId: 'SSP_2' },
    { correlationId },
    { reason },
    { supplierOrganizationId: 'ORG-A' },
    { supplierOrganizationId: '../ORG-SUP' },
  ]) {
    expect(
      await lookupSupplierSuspension(session, { ...target, ...change }, token, read.impl),
    ).toEqual(unavailable);
    expect(
      await recoverSupplierSuspension(session, { ...target, ...change }, holdId, read.impl),
    ).toEqual(unavailable);
  }
  for (const invalid of [null, correlationId, token + 'x']) {
    expect(await lookupSupplierSuspension(session, target, invalid, read.impl)).toEqual(
      unavailable,
    );
    expect(await recoverSupplierSuspension(session, target, invalid, read.impl)).toEqual(
      unavailable,
    );
  }
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
  expect(await lookupSupplierSuspension(session, target, token, read.impl)).toEqual(unavailable);
  expect(read.calls).toHaveLength(0);
});

it('cannot switch the acting tenant by naming a foreign supplier organization', async () => {
  const { token, correlationId } = await loseReply();
  const foreign = { ...target, supplierOrganizationId: 'ORG-OTHER' };
  const read = gateway(404, problem('NOT_FOUND'));
  expect(await lookupSupplierSuspension(session, foreign, token, read.impl)).toEqual(unavailable);
  expect(read.calls).toHaveLength(1);
  const { init } = read.calls[0]!;
  expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG-A');
  expect(JSON.parse(String(init?.body))).toEqual({
    supplierOrganizationId: foreign.supplierOrganizationId,
    command: target.command,
    correlationId,
  });
});

it.each([
  [200, { ...receipt, supplierId: 'SUP_2' }],
  [200, { ...receipt, suspensionId: 'SSP_0' }],
  [200, { ...receipt, command: 'REINSTATE' }],
  [200, { ...receipt, supplierStatus: 'ELIGIBLE' }],
  [200, { ...receipt, occurredAt: 'invalid' }],
  [200, { ...receipt, occurredAt: '2026-10-23T08:00:00' }],
  [200, { ...receipt, reason }],
  [403, problem('FORBIDDEN')],
  [404, problem('NOT_FOUND')],
  [503, {}],
  [0, null],
] as const)('keeps an unverifiable answer unavailable and private #%#', async (status, data) => {
  const { token, holdId } = await loseReply();
  const before = await readUnresolved(session, scope);
  const read = gateway(status, data);
  expect(await lookupSupplierSuspension(session, target, token, read.impl)).toEqual(unavailable);
  expect(read.calls).toHaveLength(1);
  const reload = gateway(status, data);
  expect(await recoverSupplierSuspension(session, target, holdId, reload.impl)).toEqual(
    unavailable,
  );
  expect(reload.calls).toHaveLength(1);
  expect(await readUnresolved(session, scope)).toEqual({ ...before, now: expect.any(Number) });
});

it.each(['token', 'hold'])(
  'discards a late receipt if a new hold replaces the original during %s lookup',
  async (source) => {
    const { token } = await loseReply();
    const held = await readUnresolved(session, scope);
    if (held.kind !== 'PENDING') throw new Error(held.kind);
    const release = releaseToken(session, scope, held.request);
    const read = gateway(200, receipt);
    const late: typeof fetch = async (url, init) => {
      await releaseUnresolved(session, scope, release);
      await settleUnresolved(await begin(), 'UNRESOLVED');
      return read.impl(url, init);
    };
    const result =
      source === 'token'
        ? await lookupSupplierSuspension(session, target, token, late)
        : await recoverSupplierSuspension(session, target, held.request.id, late);
    expect(result).toEqual(unavailable);
    expect(await lookupSupplierSuspension(session, target, token, read.impl)).toEqual(unavailable);
    expect(await recoverSupplierSuspension(session, target, held.request.id, read.impl)).toEqual(
      unavailable,
    );
    const replacement = await readUnresolved(session, scope);
    if (replacement.kind !== 'PENDING') throw new Error(replacement.kind);
    expect(replacement.request.id).not.toBe(held.request.id);
    // Even a copy of the old record under the new slot must be useless.
    mockRedis.get.mockResolvedValueOnce(mockRedis.set.mock.calls[0]![1]);
    expect(
      await recoverSupplierSuspension(session, target, replacement.request.id, read.impl),
    ).toEqual(unavailable);
    expect(read.calls).toHaveLength(1);
  },
);

it.each(['a reviewer change', 'the original expiry'])(
  'does not disclose a late receipt after %s',
  async (change) => {
    const start = Math.floor(Date.now() / 1000) * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    const { holdId } = await loseReply();
    const expiresAt = start + lookupLifetimeMs;
    clock.mockReturnValue(expiresAt - 1);
    const caller = reviewer();
    const read = gateway(200, receipt);
    const late: typeof fetch = async (url, init) => {
      if (change === 'the original expiry') clock.mockReturnValue(expiresAt);
      else Object.assign(caller, reviewer(undefined, { rasta_uid: 'USR_OTHER' }));
      return read.impl(url, init);
    };
    expect(await recoverSupplierSuspension(caller, target, holdId, late)).toEqual(unavailable);
    expect(read.calls).toHaveLength(1);
  },
);

it('keeps the signed fallback when the index fails and never guesses a missing or damaged reference', async () => {
  mockRedis.set.mockRejectedValueOnce(new Error('unavailable'));
  const { token, holdId } = await loseReply();
  const read = gateway(200, receipt);
  const recover = () => recoverSupplierSuspension(session, target, holdId, read.impl);
  mockRedis.get.mockRejectedValueOnce(new Error('unavailable'));
  expect(await recover()).toEqual(unavailable);
  mockRedis.get.mockResolvedValueOnce('corrupt');
  expect(await recover()).toEqual(unavailable);
  expect(await recover()).toEqual(unavailable);
  expect(read.calls).toHaveLength(0);
  expect(await lookupSupplierSuspension(session, target, token, read.impl)).toEqual({
    kind: 'FOUND',
    receipt,
  });
});

it('uses the sent correlation even on a conflict and waits for the runner to mark the write unresolved', async () => {
  const attempt = await begin();
  const write = gateway(409, problem('CONFLICT'), { 'retry-after': '5' });
  const result = await suspendSupplier(
    session,
    supplierId,
    { reason, latestSuspensionId: null },
    write.impl,
  );
  expect(result.kind).toBe('IN_PROGRESS');
  const read = gateway(200, receipt);
  expect(await lookupSupplierSuspension(session, target, result.recoveryToken, read.impl)).toEqual(
    unavailable,
  );
  expect(await recoverSupplierSuspension(session, target, attempt.id, read.impl)).toEqual(
    unavailable,
  );
  expect(read.calls).toHaveLength(0);
  await settleUnresolved(attempt, 'UNRESOLVED');
  expect(await lookupSupplierSuspension(session, target, result.recoveryToken, read.impl)).toEqual({
    kind: 'FOUND',
    receipt,
  });
  const correlationId = new Headers(write.calls[0]!.init?.headers).get('x-correlation-id');
  expect(JSON.parse(String(read.calls[0]!.init?.body))).toEqual({
    supplierOrganizationId,
    command: target.command,
    correlationId,
  });
  expect(await recoverSupplierSuspension(session, target, attempt.id, read.impl)).toEqual({
    kind: 'FOUND',
    receipt,
  });
  expect(read.calls[1]!.init?.body).toBe(read.calls[0]!.init?.body);
  expect(write.calls).toHaveLength(1);
});

it.each([
  { command: 'REINSTATE' },
  { body: { reason: 'دلیل متفاوت' } },
  { qualificationId: 'QUA_1' },
  { supplierId: 'SUP_2' },
])('does not issue a reference for different reserved terms #%#', async (changes) => {
  await begin(changes);
  const result = await suspendSupplier(
    session,
    supplierId,
    { reason, latestSuspensionId: null },
    gateway(504, {}).impl,
  );
  expect(result).toEqual({ kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) });
  expect(mockRedis.set).not.toHaveBeenCalled();
});

it.each([
  ['SUSPEND', 201, { id: supplierId, status: 'SUSPENDED', suspensions: [opened] }, 'CREATED'],
  ['REINSTATE', 200, { id: supplierId, status: 'ACTIVE', suspensions: [lifted] }, 'CREATED'],
  ['SUSPEND', 403, problem('FORBIDDEN'), 'FORBIDDEN'],
] as const)(
  'does not issue a reference for a conclusive %s %s reply',
  async (command, status, answer, kind) => {
    await begin({ command });
    const write = gateway(status, answer);
    const result =
      command === 'SUSPEND'
        ? await suspendSupplier(
            session,
            supplierId,
            { reason, latestSuspensionId: null },
            write.impl,
          )
        : await reinstateSupplier(
            session,
            supplierId,
            { reason, suspensionId: receipt.suspensionId },
            write.impl,
          );
    expect(write.calls).toHaveLength(1);
    expect(mockRedis.set).not.toHaveBeenCalled();
    expect(result).toEqual({
      kind,
      correlationId: expect.any(String),
      ...(kind === 'CREATED' ? { data: { id: supplierId } } : {}),
    });
  },
);
