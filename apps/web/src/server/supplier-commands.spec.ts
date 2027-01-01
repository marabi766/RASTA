/**
 * @jest-environment node
 */
import { UnresolvedSessionOrganization } from './session-organization';
import { withIndependentApplication } from './__fixtures__/supplier-decision';
import { checkQualificationDecision } from './suppliers';
import { signPayload } from './signed-payload';
import {
  ALREADY_REGISTERED_MESSAGE,
  BUSINESS_RULE_MESSAGE,
  INVALID_INPUT_MESSAGE,
  STALE_MESSAGE,
  type RegisterBody,
} from '@/lib/supplier-commands';

import {
  approveQualification,
  canActAsSupplier,
  canDecideAbout,
  canRegisterSupplier,
  isOwnCase,
  latestSuspensionIdOf,
  lookupQualificationSubmission,
  lookupSupplierRegistration,
  offerableCapabilities,
  openSupplierBaseline,
  openSuspensionIdOf,
  provenUnwritten,
  recoverQualificationSubmission,
  recoverSupplierRegistration,
  registerSupplier,
  rejectQualification,
  reinstateSupplier,
  sealSupplierBaseline,
  submitQualification,
  supplierActor,
  suspendSupplier,
  type SupplierActor,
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
  type ReserveOutcome,
  type UnresolvedAttempt,
  type UnresolvedRequest,
} from './unresolved-request';
import { memoryUnresolvedStore } from './unresolved-request-store';
import type { WebSession } from './session';
import { pinnedTokens } from '@/test/session-token';

/**
 * The supplier commands against a fake gateway: the path, the method and the
 * body of every call, that no `Idempotency-Key` is sent, how every way an answer
 * can come back is told, and who the forms are drawn for.
 */

// Exercise the shared recovery store without a socket. The hold itself uses
// memoryUnresolvedStore, so replacing a hold cannot erase the lookup fixture.
const lookupEntries = new Map<string, string>();
const mockRedis = {
  on: jest.fn(),
  set: jest.fn(async (key: string, value: string) => {
    if (!lookupEntries.has(key)) lookupEntries.set(key, value);
  }),
  get: jest.fn(async (key: string) => lookupEntries.get(key) ?? null),
};
jest.mock('ioredis', () => jest.fn(() => mockRedis));
jest.mock('./suppliers', () => {
  const actual = jest.requireActual<typeof import('./suppliers')>('./suppliers');
  return { ...actual, checkQualificationDecision: jest.fn(actual.checkQualificationDecision) };
});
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
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

function tokenOf(claims: Record<string, unknown>): string {
  return `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
}

const APPLICANT_ID = 'USR_APPLICANT';

function tokenFor(
  organizationId: string | null,
  roles: string[],
  memberships?: string[],
  identity: { sub?: string; rasta_uid?: string } = { sub: 'user-1', rasta_uid: APPLICANT_ID },
): string {
  return tokenOf({
    ...identity,
    ...(organizationId === null
      ? {}
      : {
          org_id: organizationId,
          org_roles: roles.filter((r) => r !== 'SYSTEM_ADMIN').map((r) => `${organizationId}:${r}`),
        }),
    org_ids: memberships ?? (organizationId === null ? [] : [organizationId]),
    realm_access: { roles: roles.includes('SYSTEM_ADMIN') ? ['SYSTEM_ADMIN'] : [] },
  });
}

const session = (accessToken = tokenFor('ORG-A', ['ORGANIZATION_ADMIN'])): WebSession => ({
  subject: 'user-1',
  username: 'u',
  organizationId: 'ORG-A',
  accessToken,
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf-token-for-this-session',
  issuedAt: 1_900_000_000,
});

const actorOf = (organizationId: string | null, roles: string[], memberships?: string[]) =>
  supplierActor(pinnedTokens(tokenFor(organizationId, roles, memberships))) as SupplierActor;

describe('who is offered which form', () => {
  const SUPPLIER_ORG = 'ORG-SUP';

  it.each([['ORGANIZATION_ADMIN'], ['SUPPLIER'], ['WORKSHOP'], ['CONTRACTOR']])(
    'a %s may register for its own organization and act as its supplier',
    (role) => {
      const actor = actorOf(SUPPLIER_ORG, [role]);
      expect(canRegisterSupplier(actor)).toBe(true);
      expect(canActAsSupplier(actor, SUPPLIER_ORG)).toBe(true);
      expect(canDecideAbout(actor, SUPPLIER_ORG)).toBe(false);
    },
  );

  it('refuses a supplier-side person on another organization’s supplier', () => {
    expect(canActAsSupplier(actorOf('ORG-OTHER', ['SUPPLIER']), SUPPLIER_ORG)).toBe(false);
  });

  it('has no registration for a token with no organization, and none for the platform roles or others', () => {
    expect(canRegisterSupplier(actorOf(null, ['SYSTEM_ADMIN']))).toBe(false);
    expect(canRegisterSupplier(actorOf('ORG-UNION', ['UNION_ADMIN']))).toBe(false);
    // The realm role adds to a membership role; it is not a supplier-side role.
    expect(canRegisterSupplier(actorOf('ORG-UNION', ['SYSTEM_ADMIN', 'FLEET_MANAGER']))).toBe(
      false,
    );
    expect(canRegisterSupplier(actorOf('ORG-A', ['FLEET_MANAGER']))).toBe(false);
    expect(canRegisterSupplier(actorOf('ORG-A', ['DRIVER']))).toBe(false);
  });

  it.each([['UNION_ADMIN'], ['SYSTEM_ADMIN']])(
    'a %s decides about another organization’s supplier and cannot submit for it',
    (role) => {
      const actor = actorOf(
        'ORG-UNION',
        role === 'SYSTEM_ADMIN' ? [role, 'FLEET_MANAGER'] : [role],
      );
      expect(canDecideAbout(actor, SUPPLIER_ORG)).toBe(true);
      expect(canActAsSupplier(actor, SUPPLIER_ORG)).toBe(false);
      expect(isOwnCase(actor, SUPPLIER_ORG)).toBe(false);
    },
  );

  it('lets a platform administrator with no organization decide, because no decision names a tenant', () => {
    expect(canDecideAbout(actorOf(null, ['SYSTEM_ADMIN']), SUPPLIER_ORG)).toBe(true);
  });

  it('refuses a decision to a platform operator who belongs to the supplier’s own organization', () => {
    const acting = actorOf(SUPPLIER_ORG, ['UNION_ADMIN']);
    expect(canDecideAbout(acting, SUPPLIER_ORG)).toBe(false);
    expect(isOwnCase(acting, SUPPLIER_ORG)).toBe(true);
  });

  it('judges self-decision on the whole membership set, not on the organization it acts for', () => {
    // Acting for the union, but also a member of the supplier's organization: the
    // service refuses (the D-2 bypass), so the form is not drawn.
    const actor = actorOf('ORG-UNION', ['UNION_ADMIN'], ['ORG-UNION', SUPPLIER_ORG]);
    expect(canDecideAbout(actor, SUPPLIER_ORG)).toBe(false);
    expect(isOwnCase(actor, SUPPLIER_ORG)).toBe(true);
  });

  it('refuses the oversight role whatever else it holds', () => {
    const auditor = actorOf(SUPPLIER_ORG, ['SUPPLIER', 'AUDITOR']);
    expect(canRegisterSupplier(auditor)).toBe(false);
    expect(canActAsSupplier(auditor, SUPPLIER_ORG)).toBe(false);
    const operator = actorOf('ORG-UNION', ['UNION_ADMIN', 'AUDITOR']);
    expect(canDecideAbout(operator, SUPPLIER_ORG)).toBe(false);
  });

  it('offers nothing for a token that cannot be read', () => {
    expect(supplierActor(pinnedTokens('not-a-jwt'))).toBeNull();
    expect(supplierActor(pinnedTokens(tokenOf({ org_id: 'ORG-A', org_ids: [] })))).toBeNull();
  });
});

describe('the capabilities a submission may still be sent for', () => {
  it('blocks one awaiting a decision and one approved, and none that was rejected', () => {
    expect(offerableCapabilities([])).toEqual(['GOODS_SUPPLY', 'WORKSHOP_SERVICE', 'CONTRACTING']);
    expect(
      offerableCapabilities([
        { capability: 'GOODS_SUPPLY', state: 'SUBMITTED' },
        { capability: 'WORKSHOP_SERVICE', state: 'APPROVED' },
        { capability: 'CONTRACTING', state: 'REJECTED' },
      ]),
    ).toEqual(['CONTRACTING']);
  });
});

describe('the baseline', () => {
  const BASE = {
    supplierId: 'SUP_1',
    command: 'APPROVE_QUALIFICATION',
    qualificationId: 'QUA_1',
    suspensionId: null,
  } as const;

  it('opens for the session and command it was minted for, and carries the qualification', () => {
    const s = session();
    expect(openSupplierBaseline(s, sealSupplierBaseline(s, BASE), 'APPROVE_QUALIFICATION')).toEqual(
      BASE,
    );
  });

  it('does not open for another command, another login, a forgery or a token of another purpose', () => {
    const s = session();
    const token = sealSupplierBaseline(s, BASE);
    expect(openSupplierBaseline(s, token, 'REJECT_QUALIFICATION')).toBeNull();
    expect(
      openSupplierBaseline({ ...s, csrfToken: 'another-login' }, token, 'APPROVE_QUALIFICATION'),
    ).toBeNull();
    expect(openSupplierBaseline(s, `${token}x`, 'APPROVE_QUALIFICATION')).toBeNull();
    expect(openSupplierBaseline(s, undefined, 'APPROVE_QUALIFICATION')).toBeNull();
    const other = signPayload(s, 'asset-lifecycle-baseline', { ...BASE }, 60);
    expect(openSupplierBaseline(s, other, 'APPROVE_QUALIFICATION')).toBeNull();
  });

  it('is refused once its half hour has passed', () => {
    const s = session();
    const token = signPayload(s, 'supplier-baseline', { ...BASE }, -1);
    expect(openSupplierBaseline(s, token, 'APPROVE_QUALIFICATION')).toBeNull();
  });

  it('carries the suspension episode it was drawn on, and opens only with one stated', () => {
    const s = session();
    const lifting = {
      ...BASE,
      command: 'REINSTATE',
      qualificationId: null,
      suspensionId: 'SSP_A',
    } as const;
    expect(openSupplierBaseline(s, sealSupplierBaseline(s, lifting), 'REINSTATE')).toEqual(lifting);
    // A token minted before the episode was part of it names none, and is refused.
    const older = { supplierId: lifting.supplierId, command: 'REINSTATE', qualificationId: null };
    expect(
      openSupplierBaseline(s, signPayload(s, 'supplier-baseline', older, 60), 'REINSTATE'),
    ).toBeNull();
  });
});

describe('the episode a suspension command is drawn on', () => {
  const at = (id: string, suspendedAt: string, open = false) => ({ id, suspendedAt, open });

  it('is the newest for a suspension — by instant, then by id — and none for an empty history', () => {
    expect(latestSuspensionIdOf([])).toBeNull();
    expect(
      latestSuspensionIdOf([
        at('SSP_A', '2026-05-01T00:00:00.000Z'),
        at('SSP_C', '2026-07-01T00:00:00.000Z'),
        at('SSP_B', '2026-06-01T00:00:00.000Z'),
      ]),
    ).toBe('SSP_C');
    // Whatever order the read returned them in, and one instant in two zones.
    expect(
      latestSuspensionIdOf([
        at('SSP_B', '2026-07-01T03:30:00.000+03:30'),
        at('SSP_A', '2026-07-01T00:00:00.000Z'),
      ]),
    ).toBe('SSP_B');
  });

  it('is the open one for a reinstatement, and none when the record shows none open', () => {
    expect(openSuspensionIdOf([at('SSP_A', '2026-05-01T00:00:00.000Z')])).toBeNull();
    expect(
      openSuspensionIdOf([
        at('SSP_B', '2026-06-01T00:00:00.000Z', true),
        at('SSP_A', '2026-05-01T00:00:00.000Z'),
      ]),
    ).toBe('SSP_B');
  });
});

describe('which failed write may be said as "nothing changed" (Codex review of PR 366, finding 3)', () => {
  it.each([
    [401, 'TOKEN_EXPIRED'],
    [401, 'UNAUTHENTICATED'],
    [429, 'RATE_LIMIT_EXCEEDED'],
    [413, 'PAYLOAD_TOO_LARGE'],
  ])('a %i with the documented code %s is proven unwritten', (status, code) => {
    expect(provenUnwritten(status, code)).toBe(true);
  });

  const AMBIGUOUS: readonly [number, string | undefined, string][] = [
    [500, 'INTERNAL_ERROR', 'a post-commit read failed'],
    [503, 'UPSTREAM_UNAVAILABLE', 'an upstream reset after the commit'],
    [503, undefined, 'a 5xx carries no readable code'],
    [502, undefined, 'a bad gateway'],
    [413, undefined, 'a proxy page with no platform code'],
    [418, 'NOT_A_PLATFORM_CODE', 'an undocumented code'],
  ];
  it.each(AMBIGUOUS)('a %i (%s) is not: %s', (status, code) => {
    expect(provenUnwritten(status, code)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly cache: RequestCache | undefined;
  readonly redirect: RequestRedirect | undefined;
}

function gateway(status: number, body: unknown, headers: Record<string, string> = {}) {
  const seen: Seen[] = [];
  const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      cache: init?.cache,
      redirect: init?.redirect,
    });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  }) as typeof fetch;
  return { impl, seen };
}

const problem = (
  code: string,
  message: string,
  details?: { path: string; message: string; code?: string }[],
) => ({
  code,
  message,
  ...(details ? { details } : {}),
  correlationId: 'corr-1',
  timestamp: '2026-10-23T08:00:00.000Z',
});

const S = session();
const submitted = {
  id: 'QUA_1',
  capability: 'GOODS_SUPPLY',
  state: 'SUBMITTED',
  submittedBy: APPLICANT_ID,
  submittedAt: '2026-10-23T08:00:00.000Z',
  statement: null,
  decidedBy: null,
  decidedAt: null,
  rejectionReason: null,
  current: false,
  evidence: [{ documentId: 'DOC_1', label: null }],
};

beforeEach(() => useUnresolvedStore(memoryUnresolvedStore()));
afterEach(() => useUnresolvedStore());

describe('private recovery of an unresolved supplier registration', () => {
  const scope = supplierWriteScope(null);
  const body: RegisterBody = { displayName: 'تأمین‌کننده خصوصی', capabilities: ['GOODS_SUPPLY'] };
  const receipt = {
    supplierId: 'SUP_ORIGINAL',
    registeredAt: '2026-10-23T08:00:00.000Z',
    supplierStatus: 'ACTIVE',
  };
  const profile = {
    id: receipt.supplierId,
    organizationId: S.organizationId,
    displayName: body.displayName,
    status: receipt.supplierStatus,
    capabilities: body.capabilities,
    qualifiedFor: [],
    registeredAt: receipt.registeredAt,
    registeredBy: APPLICANT_ID,
    qualifications: [],
    suspensions: [],
  };
  const lookupUrl = 'http://gateway.test:3000/v1/suppliers/registrations/lookup';
  const unavailable = { kind: 'UNAVAILABLE' };

  beforeEach(() => {
    lookupEntries.clear();
    mockRedis.set.mockClear();
    mockRedis.get.mockClear();
  });

  function tryReserve(): Promise<ReserveOutcome> {
    return reserveUnresolved(S, scope, {
      key: 'registration-form',
      digest: requestDigest(S, SUPPLIER_WRITE_PURPOSE, body),
      ref: null,
      issuedAt: Date.now(),
      deadline: null,
      windowMs: null,
    });
  }

  async function reserve(): Promise<UnresolvedAttempt> {
    const reservation = await tryReserve();
    if (reservation.kind !== 'RESERVED') throw new Error(reservation.kind);
    return reservation.attempt;
  }

  async function lostResponse(): Promise<{ token: string; correlationId: string; holdId: string }> {
    const attempt = await reserve();
    const write = gateway(201, profile);
    const result = await registerSupplier(S, body, async (url, init) => {
      await write.impl(url, init);
      throw new TypeError('connection lost after dispatch');
    });
    expect(write.seen).toHaveLength(1);
    expect(write.seen[0]).toMatchObject({
      method: 'POST',
      url: 'http://gateway.test:3000/v1/suppliers',
      body,
    });
    expect(result.kind).toBe('UNKNOWN_OUTCOME');
    expect(result.correlationId).toBe(write.seen[0]!.headers.get('x-correlation-id'));
    if (!result.recoveryToken) throw new Error('Missing registration recovery token');
    expect(await settleUnresolved(attempt, 'UNRESOLVED')).toBe(true);
    return { token: result.recoveryToken, correlationId: result.correlationId, holdId: attempt.id };
  }

  it('does not send a registration when the token no longer grants the pinned organization', async () => {
    const { impl, seen } = gateway(201, profile);
    const stale = { ...S, accessToken: tokenFor('ORG-B', ['ORGANIZATION_ADMIN']) };
    await expect(registerSupplier(stale, body, impl)).rejects.toBeInstanceOf(
      UnresolvedSessionOrganization,
    );
    expect(seen).toHaveLength(0);
  });

  it('recovers the original registration and live status without retrying or granting eligibility', async () => {
    const { token, correlationId } = await lostResponse();
    const held = await readUnresolved(S, scope);
    if (held.kind !== 'PENDING') throw new Error(held.kind);
    expect(JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString())).toEqual({
      holdId: held.request.id,
      correlationId,
      exp: expect.any(Number),
    });
    for (const supplierStatus of ['ACTIVE', 'SUSPENDED']) {
      const current = { ...receipt, supplierStatus };
      const { impl, seen } = gateway(200, current, { 'cache-control': 'private, no-store' });
      expect(await lookupSupplierRegistration(S, token, impl)).toEqual({
        kind: 'FOUND',
        receipt: current,
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        method: 'POST',
        url: lookupUrl,
        cache: 'no-store',
        redirect: 'manual',
      });
      expect(seen[0]!.body).toEqual({ correlationId });
      const { headers } = seen[0]!;
      expect(headers.get('authorization')).toBe(`Bearer ${S.accessToken}`);
      expect(headers.get('x-organization-id')).toBe(S.organizationId);
      expect(headers.get('x-correlation-id')).toEqual(expect.any(String));
      expect(headers.get('x-correlation-id')).not.toBe(correlationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
    expect(await tryReserve()).toEqual({
      kind: 'HELD',
      reason: 'RECONCILE_ONLY',
      request: held.request,
    });
  });

  it('reloads just the pending hold after a lost browser reply and reads the live receipt each time', async () => {
    const start = Date.now();
    const expiresAt = (Math.floor(start / 1000) + 30 * 60) * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const { correlationId, token } = await lostResponse();
      const held = await readUnresolved(S, scope);
      if (held.kind !== 'PENDING') throw new Error(held.kind);
      const { id } = held.request;
      expect(held.request.ref).toBeNull();
      expect(mockRedis.set).toHaveBeenCalledTimes(1);
      expect(mockRedis.set).toHaveBeenCalledWith(
        expect.stringMatching(/^rasta:web:supplier-registration-lookup:v1:[\w-]{43}$/),
        expect.any(String),
        'PXAT',
        expiresAt,
        'NX',
      );
      const stored = mockRedis.set.mock.calls[0]!.join(' ');
      for (const value of [
        S.subject,
        S.organizationId!,
        S.csrfToken,
        S.accessToken,
        APPLICANT_ID,
        body.displayName,
        receipt.supplierId,
        correlationId,
        token,
        id,
      ])
        expect(stored).not.toContain(value);

      const refreshed = {
        ...session(tokenFor('ORG-A', ['SUPPLIER'])),
        accessTokenExpiresAt: expiresAt / 1000 + 600,
      };
      clock.mockReturnValue(expiresAt - 1);
      for (const supplierStatus of ['ACTIVE', 'SUSPENDED']) {
        const current = { ...receipt, supplierStatus };
        const { impl, seen } = gateway(200, current);
        expect(await recoverSupplierRegistration(refreshed, id, impl)).toEqual({
          kind: 'FOUND',
          receipt: current,
        });
        expect(seen).toMatchObject([
          {
            method: 'POST',
            url: lookupUrl,
            body: { correlationId },
            cache: 'no-store',
            redirect: 'manual',
          },
        ]);
        expect(seen[0]!.body).toEqual({ correlationId });
        const { headers } = seen[0]!;
        expect(headers.get('authorization')).toBe(`Bearer ${refreshed.accessToken}`);
        expect(headers.get('x-organization-id')).toBe(S.organizationId);
        expect(headers.get('x-correlation-id')).not.toBe(correlationId);
        expect(headers.has('idempotency-key')).toBe(false);
      }
      clock.mockReturnValue(expiresAt);
      const { impl, seen } = gateway(200, receipt);
      expect(await recoverSupplierRegistration(refreshed, id, impl)).toEqual(unavailable);
      expect(await lookupSupplierRegistration(refreshed, token, impl)).toEqual(unavailable);
      expect(seen).toEqual([]);
      expect(await readUnresolved(refreshed, scope)).toEqual({ ...held, now: expect.any(Number) });
      expect(mockRedis.set).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('can reload an in-progress registration after access expires during dispatch and is renewed', async () => {
    const start = Math.floor(Date.now() / 1000) * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const attempt = await reserve();
      const caller = { ...S, accessTokenExpiresAt: start / 1000 + 1 };
      const write = gateway(409, problem('CONFLICT', 'waiting'), { 'retry-after': '1' });
      const result = await registerSupplier(caller, body, async (url, init) => {
        clock.mockReturnValue(start + 1000);
        return write.impl(url, init);
      });
      expect(result.kind).toBe('IN_PROGRESS');
      expect(result.recoveryToken).toEqual(expect.any(String));
      expect(await settleUnresolved(attempt, 'UNRESOLVED')).toBe(true);
      const { impl, seen } = gateway(200, receipt);
      expect(await recoverSupplierRegistration(caller, attempt.id, impl)).toEqual(unavailable);
      expect(seen).toEqual([]);
      expect(await recoverSupplierRegistration(S, attempt.id, impl)).toEqual({
        kind: 'FOUND',
        receipt,
      });
      expect(seen).toMatchObject([
        { url: lookupUrl, body: { correlationId: result.correlationId } },
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it('does not save a dispatched registration under a replacement actor', async () => {
    await reserve();
    const caller = { ...S };
    const write = gateway(504, {});
    const result = await registerSupplier(caller, body, async (url, init) => {
      caller.accessToken = tokenFor('ORG-A', ['SUPPLIER'], undefined, {
        sub: S.subject,
        rasta_uid: 'USR_2',
      });
      return write.impl(url, init);
    });
    expect(result.kind).toBe('UNKNOWN_OUTCOME');
    expect(result).not.toHaveProperty('recoveryToken');
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it('rejects altered correlations, other actors, logins, tenants and lost authority before dispatch', async () => {
    const { token, correlationId, holdId } = await lostResponse();
    const { impl, seen } = gateway(200, receipt);
    const [payload, signature] = token.split('.');
    const altered = Buffer.from(payload!, 'base64url')
      .toString()
      .replace(correlationId, 'ea564156-6d3e-446b-871b-65624f3d37cb');
    const tampered = `${Buffer.from(altered).toString('base64url')}.${signature}`;
    for (const bad of [tampered, correlationId, { correlationId }, 'registration-form', null]) {
      expect(await lookupSupplierRegistration(S, bad, impl)).toEqual(unavailable);
      expect(await recoverSupplierRegistration(S, bad, impl)).toEqual(unavailable);
    }
    expect(mockRedis.get).not.toHaveBeenCalled();
    for (const caller of [
      { ...S, subject: 'user-2' },
      { ...S, csrfToken: 'another-login' },
      { ...session(tokenFor('ORG-B', ['SUPPLIER'])), organizationId: 'ORG-B' },
      session(tokenFor('ORG-A', ['SUPPLIER'], undefined, { sub: S.subject, rasta_uid: 'USR_2' })),
      session(tokenFor('ORG-A', ['SUPPLIER'], undefined, {})),
      session(tokenFor('ORG-A', ['SUPPLIER'], ['ORG-B'])),
      session(tokenFor('ORG-A', ['SUPPLIER', 'AUDITOR'])),
      session(tokenFor('ORG-A', ['SYSTEM_ADMIN'])),
      { ...S, accessTokenExpiresAt: Math.floor(Date.now() / 1000) },
    ]) {
      expect(await lookupSupplierRegistration(caller, token, impl)).toEqual(unavailable);
      expect(await recoverSupplierRegistration(caller, holdId, impl)).toEqual(unavailable);
    }
    expect(seen).toEqual([]);
  });

  it('keeps the signed fallback and hold when saving the reload reference fails', async () => {
    mockRedis.set.mockRejectedValueOnce(new Error('store unavailable'));
    const { token, holdId } = await lostResponse();
    const { impl, seen } = gateway(200, receipt);
    expect(await recoverSupplierRegistration(S, holdId, impl)).toEqual(unavailable);
    expect(seen).toEqual([]);
    expect(await lookupSupplierRegistration(S, token, impl)).toEqual({ kind: 'FOUND', receipt });
    expect(await tryReserve()).toMatchObject({ kind: 'HELD', reason: 'RECONCILE_ONLY' });
  });

  it('refuses a forged, corrupt or unreadable stored reference without falling back to a search', async () => {
    const { holdId, token } = await lostResponse();
    const { impl, seen } = gateway(200, receipt);
    const [, raw] = mockRedis.set.mock.calls[0]!;
    for (const bad of [token, 'x'.repeat(513), raw.slice(1), `${raw}!`, null]) {
      mockRedis.get.mockResolvedValueOnce(bad);
      expect(await recoverSupplierRegistration(S, holdId, impl)).toEqual(unavailable);
    }
    mockRedis.get.mockRejectedValueOnce(new Error('store unavailable'));
    expect(await recoverSupplierRegistration(S, holdId, impl)).toEqual(unavailable);
    expect(seen).toEqual([]);
    expect(await tryReserve()).toMatchObject({ kind: 'HELD', reason: 'RECONCILE_ONLY' });
  });

  it.each([
    ['ORG-A', { kind: 'CREATED', data: { id: profile.id } }],
    ['ORG-B', { kind: 'UNKNOWN_OUTCOME' }],
  ] as const)(
    'confirms only the pinned owner when a multi-organization supplier receives a profile for %s',
    async (organizationId, expected) => {
      const owner = session(
        tokenOf({
          sub: S.subject,
          rasta_uid: APPLICANT_ID,
          org_id: 'ORG-B',
          org_ids: ['ORG-A', 'ORG-B'],
          org_roles: ['ORG-A:SUPPLIER', 'ORG-B:SUPPLIER'],
        }),
      );
      const { impl, seen } = gateway(201, { ...profile, organizationId });
      const result = await registerSupplier(owner, body, impl);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.headers.get('x-organization-id')).toBe(owner.organizationId);
      expect(result).toEqual({
        ...expected,
        correlationId: seen[0]!.headers.get('x-correlation-id'),
      });
    },
  );

  it.each([
    ['foreign organization', { ...profile, organizationId: 'ORG-B', id: 'SUP_FOREIGN' }],
    ['missing organization', { id: profile.id }],
    ['padded organization', { ...profile, organizationId: ' ORG-A ' }],
    ['empty ID', { ...profile, id: '' }],
    ['blank ID', { ...profile, id: '   ' }],
    ['padded ID', { ...profile, id: ' SUP_ORIGINAL ' }],
    ['relative path', { ...profile, id: '..' }],
    ['path separator', { ...profile, id: 'SUP/OTHER' }],
    ['encoded separator', { ...profile, id: 'SUP%2FOTHER' }],
    ['query', { ...profile, id: 'SUP_1?org=other' }],
    ['overlong ID', { ...profile, id: 'S'.repeat(65) }],
  ] as const)(
    'keeps an untrusted registration recoverable without retry for %s',
    async (_, answer) => {
      const attempt = await reserve();
      const write = gateway(201, answer);
      const result = await registerSupplier(S, body, write.impl);
      expect(write.seen).toHaveLength(1);
      const correlationId = write.seen[0]!.headers.get('x-correlation-id');
      expect(result).toEqual({
        kind: 'UNKNOWN_OUTCOME',
        correlationId,
        recoveryToken: expect.any(String),
      });
      expect(await settleUnresolved(attempt, 'UNRESOLVED')).toBe(true);
      expect(await tryReserve()).toMatchObject({ kind: 'HELD', reason: 'RECONCILE_ONLY' });
      const lookup = gateway(200, receipt);
      expect(await lookupSupplierRegistration(S, result.recoveryToken, lookup.impl)).toEqual({
        kind: 'FOUND',
        receipt,
      });
      expect(lookup.seen).toMatchObject([{ method: 'POST', url: lookupUrl }]);
      expect(lookup.seen[0]!.body).toEqual({ correlationId });
    },
  );

  it.each([
    [201, profile, 'CREATED'],
    [409, problem('ALREADY_EXISTS', 'private'), 'INVALID'],
  ] as const)('issues no recovery token after a definitive %i', async (status, answer, kind) => {
    await reserve();
    const result = await registerSupplier(S, body, gateway(status, answer).impl);
    expect(result.kind).toBe(kind);
    expect(result).not.toHaveProperty('recoveryToken');
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it('requires a matching in-flight reservation to issue a token and a settled hold to use it', async () => {
    const failed = gateway(504, {}).impl;
    expect(await registerSupplier(S, body, failed)).not.toHaveProperty('recoveryToken');
    const attempt = await reserve();
    const changed = { ...body, displayName: 'نام دیگر' };
    expect(await registerSupplier(S, changed, failed)).not.toHaveProperty('recoveryToken');
    expect(mockRedis.set).not.toHaveBeenCalled();
    const { recoveryToken } = await registerSupplier(S, body, failed);
    expect(recoveryToken).toEqual(expect.any(String));
    const { impl, seen } = gateway(200, receipt);
    expect(await lookupSupplierRegistration(S, recoveryToken, impl)).toEqual(unavailable);
    expect(await recoverSupplierRegistration(S, attempt.id, impl)).toEqual(unavailable);
    await settleUnresolved(attempt, 'UNRESOLVED');
    const later = Date.now() + 31 * 60_000;
    const renewed = { ...S, accessTokenExpiresAt: Math.floor(later / 1000) + 600 };
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    try {
      expect(await lookupSupplierRegistration(renewed, recoveryToken, impl)).toEqual(unavailable);
    } finally {
      clock.mockRestore();
    }
    expect(seen).toEqual([]);
  });

  it.each([
    [401, problem('TOKEN_EXPIRED', 'private')],
    [403, problem('FORBIDDEN', 'private')],
    [404, problem('NOT_FOUND', 'missing or foreign')],
    [503, receipt],
    [307, receipt],
    [200, [receipt, receipt]],
    [200, { ...receipt, supplierId: '../other' }],
    [200, { ...receipt, registeredAt: '2026-02-31T12:00:00Z' }],
    [200, { ...receipt, supplierStatus: 'UNKNOWN' }],
    [200, { ...receipt, eligible: true }],
    [200, { ...receipt, displayName: body.displayName }],
  ] as const)('discloses nothing on a refusal or unsafe receipt #%#', async (status, answer) => {
    const { token, holdId } = await lostResponse();
    const { impl, seen } = gateway(status, answer);
    expect(await lookupSupplierRegistration(S, token, impl)).toEqual(unavailable);
    expect(seen.map((call) => call.url)).toEqual([lookupUrl]);
    const reload = gateway(status, answer);
    expect(await recoverSupplierRegistration(S, holdId, reload.impl)).toEqual(unavailable);
    expect(reload.seen.map((call) => call.url)).toEqual([lookupUrl]);
    expect(await tryReserve()).toMatchObject({ kind: 'HELD', reason: 'RECONCILE_ONLY' });
  });

  it('discards a late registration receipt if authority expires during lookup', async () => {
    const { token } = await lostResponse();
    const { impl, seen } = gateway(200, receipt);
    const clock = jest.spyOn(Date, 'now');
    try {
      const late: typeof fetch = async (url, init) => {
        const reply = await impl(url, init);
        clock.mockReturnValue(S.accessTokenExpiresAt * 1000);
        return reply;
      };
      expect(await lookupSupplierRegistration(S, token, late)).toEqual(unavailable);
      expect(seen).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('discards a late reply if the registration hold has been replaced', async () => {
    const { token } = await lostResponse();
    const held = await readUnresolved(S, scope);
    if (held.kind !== 'PENDING') throw new Error(held.kind);
    const release = releaseToken(S, scope, held.request);
    const { impl, seen } = gateway(200, receipt);
    const late: typeof fetch = async (url, init) => {
      await releaseUnresolved(S, scope, release);
      await settleUnresolved(await reserve(), 'UNRESOLVED');
      return impl(url, init);
    };
    expect(await lookupSupplierRegistration(S, token, late)).toEqual(unavailable);
    expect(await lookupSupplierRegistration(S, token, impl)).toEqual(unavailable);
    expect(seen).toHaveLength(1);
  });

  it('rejects a replaced hold, a late receipt and a reference copied to an identical new form', async () => {
    const { holdId } = await lostResponse();
    const held = await readUnresolved(S, scope);
    if (held.kind !== 'PENDING') throw new Error(held.kind);
    const [, raw] = mockRedis.set.mock.calls[0]!;
    const { impl, seen } = gateway(200, receipt);
    const late: typeof fetch = async (url, init) => {
      await releaseUnresolved(S, scope, releaseToken(S, scope, held.request));
      await settleUnresolved(await reserve(), 'UNRESOLVED');
      return impl(url, init);
    };
    expect(await recoverSupplierRegistration(S, holdId, late)).toEqual(unavailable);
    const next = await readUnresolved(S, scope);
    if (next.kind !== 'PENDING') throw new Error(next.kind);
    expect(next.request.id).not.toBe(holdId);
    expect(await recoverSupplierRegistration(S, holdId, impl)).toEqual(unavailable);
    expect(await recoverSupplierRegistration(S, next.request.id, impl)).toEqual(unavailable);
    mockRedis.get.mockResolvedValueOnce(raw);
    expect(await recoverSupplierRegistration(S, next.request.id, impl)).toEqual(unavailable);
    expect(seen).toHaveLength(1);
    expect(await readUnresolved(S, scope)).toEqual({ ...next, now: expect.any(Number) });
  });

  it('discards the receipt if the platform actor changes during reload', async () => {
    const { holdId } = await lostResponse();
    const caller = { ...S };
    const { impl, seen } = gateway(200, receipt);
    const late: typeof fetch = async (url, init) => {
      caller.accessToken = tokenFor('ORG-A', ['SUPPLIER'], undefined, {
        sub: S.subject,
        rasta_uid: 'USR_2',
      });
      return impl(url, init);
    };
    expect(await recoverSupplierRegistration(caller, holdId, late)).toEqual(unavailable);
    expect(seen).toHaveLength(1);
  });
});

describe('private lookup of an unresolved qualification submission', () => {
  const supplierId = 'SUP_1';
  const scope = supplierWriteScope(supplierId);
  const body = {
    capability: 'GOODS_SUPPLY' as const,
    statement: 'شرح خصوصی',
    evidence: [{ documentId: 'DOC_PRIVATE', label: 'برچسب خصوصی' }],
  };
  const submission = { ...submitted, ...body };
  const receipt = {
    id: 'QUA_1',
    supplierId,
    capability: body.capability,
    state: 'SUBMITTED',
    submittedAt: '2026-10-23T08:00:00.000Z',
    supplierStatus: 'ACTIVE',
    current: false,
  };
  const unavailable = { kind: 'UNAVAILABLE' };

  beforeEach(() => {
    lookupEntries.clear();
    mockRedis.set.mockClear();
    mockRedis.get.mockClear();
  });

  function tryReserve(statement = body.statement): Promise<ReserveOutcome> {
    return reserveUnresolved(S, scope, {
      key: 'form-key',
      digest: requestDigest(S, SUPPLIER_WRITE_PURPOSE, {
        command: 'SUBMIT_QUALIFICATION',
        supplierId,
        qualificationId: null,
        body: { ...body, statement },
      }),
      ref: null,
      issuedAt: Date.now(),
      deadline: null,
      windowMs: null,
    });
  }

  async function reserve(statement = body.statement): Promise<UnresolvedAttempt> {
    const reservation = await tryReserve(statement);
    if (reservation.kind !== 'RESERVED') throw new Error(reservation.kind);
    return reservation.attempt;
  }

  async function pending(): Promise<UnresolvedRequest> {
    const held = await readUnresolved(S, scope);
    if (held.kind !== 'PENDING') throw new Error(held.kind);
    return held.request;
  }

  it('confirms the matching applicant view with only the new qualification id', async () => {
    const attempt = await reserve();
    const { impl, seen } = gateway(201, submission);
    const result = await submitQualification(S, supplierId, body, impl);
    expect(seen).toHaveLength(1);
    expect(result).toEqual({
      kind: 'CREATED',
      data: { id: submission.id },
      correlationId: seen[0]!.headers.get('x-correlation-id'),
    });
    expect(await settleUnresolved(attempt, 'CONFIRMED')).toBe(true);
    expect(await readUnresolved(S, scope)).toEqual({ kind: 'NONE' });
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it.each([
    [{ sub: S.subject }, 'CREATED'],
    [{}, 'UNKNOWN_OUTCOME'],
  ] as const)(
    'uses the bearer subject only when available without a platform id #%#',
    async (identity, kind) => {
      const caller = session(tokenFor('ORG-A', ['SUPPLIER'], undefined, identity));
      const { impl } = gateway(201, { ...submission, submittedBy: S.subject });
      expect((await submitQualification(caller, supplierId, body, impl)).kind).toBe(kind);
    },
  );

  it.each([
    null,
    { id: submission.id },
    receipt,
    { ...submission, id: ' ' },
    { ...submission, submittedBy: undefined },
    { ...submission, submittedBy: 'USR_OTHER' },
    { ...submission, submittedBy: S.subject },
    { ...submission, capability: 'CONTRACTING' },
    { ...submission, state: 'APPROVED' },
    { ...submission, state: 'REJECTED' },
    { ...submission, current: true },
    { ...submission, submittedAt: '2026-02-31T12:00:00Z' },
    { ...submission, decidedBy: 'USR_REVIEWER' },
    { ...submission, decidedAt: submission.submittedAt },
    { ...submission, rejectionReason: 'private' },
    { ...submission, decisionNote: 'private' },
    { ...submission, statement: 'متن دیگر' },
    { ...submission, evidence: [] },
    { ...submission, evidence: [...body.evidence, ...body.evidence] },
    { ...submission, evidence: [{ ...body.evidence[0], documentId: 'DOC_OTHER' }] },
    { ...submission, evidence: [{ ...body.evidence[0], label: null }] },
  ])('keeps an unsafe submission reply held for private lookup only #%#', async (answer) => {
    const attempt = await reserve();
    const write = gateway(201, answer);
    const result = await submitQualification(S, supplierId, body, write.impl);
    expect(write.seen).toHaveLength(1);
    const correlationId = write.seen[0]!.headers.get('x-correlation-id');
    expect(result).toEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId,
      recoveryToken: expect.any(String),
    });
    if (!result.recoveryToken) throw new Error('Missing recovery token');
    const decoded = Buffer.from(result.recoveryToken.split('.')[0]!, 'base64url').toString();
    expect(JSON.parse(decoded)).toEqual({
      holdId: attempt.id,
      supplierId,
      capability: body.capability,
      correlationId,
      exp: expect.any(Number),
    });
    expect(await settleUnresolved(attempt, 'UNRESOLVED')).toBe(true);
    const held = await pending();
    expect(held).toMatchObject({ id: attempt.id, inFlight: false });
    const lookup = gateway(200, receipt);
    expect(
      await lookupQualificationSubmission(S, supplierId, result.recoveryToken, lookup.impl),
    ).toEqual({
      kind: 'FOUND',
      receipt,
    });
    expect(lookup.seen).toHaveLength(1);
    expect(lookup.seen[0]).toMatchObject({
      method: 'POST',
      url: 'http://gateway.test:3000/v1/suppliers/SUP_1/qualifications/lookup',
    });
    expect(lookup.seen[0]!.body).toEqual({ correlationId });
    expect(await tryReserve()).toEqual({ kind: 'HELD', reason: 'RECONCILE_ONLY', request: held });
    expect(await pending()).toEqual(held);
  });

  async function lostResponse(): Promise<{ token: string; correlationId: string }> {
    const attempt = await reserve();
    const sent: (string | null)[] = [];
    const result = await submitQualification(S, supplierId, body, async (_url, init) => {
      sent.push(new Headers(init?.headers).get('x-correlation-id'));
      throw new TypeError('connection lost after dispatch');
    });
    expect(result.kind).toBe('UNKNOWN_OUTCOME');
    expect(sent).toEqual([result.correlationId]);
    if (!result.recoveryToken) throw new Error('Missing recovery token');
    await settleUnresolved(attempt, 'UNRESOLVED');
    return { token: result.recoveryToken, correlationId: result.correlationId };
  }

  async function dropBrowserReply(): Promise<string> {
    const attempt = await reserve();
    const write = gateway(504, {});
    // Discard the entire result, including the signed recovery token.
    await submitQualification(S, supplierId, body, write.impl);
    expect(write.seen).toHaveLength(1);
    expect(await settleUnresolved(attempt, 'UNRESOLVED')).toBe(true);
    const original = write.seen[0]!.headers.get('x-correlation-id');
    if (!original) throw new Error('Missing original correlation');
    return original;
  }

  it('recovers the original receipt after losing the browser reply without storing private data or resending', async () => {
    const start = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const correlationId = await dropBrowserReply();
      const held = await pending();
      const expiresAt = start + 30 * 60_000;
      expect(mockRedis.set).toHaveBeenCalledTimes(1);
      expect(mockRedis.set).toHaveBeenCalledWith(
        expect.stringMatching(/^rasta:web:supplier-qualification-lookup:v1:[\w-]{43}$/),
        expect.any(String),
        'PXAT',
        expiresAt,
        'NX',
      );
      const [, raw] = mockRedis.set.mock.calls[0]!;
      expect(JSON.parse(raw)).toEqual({
        correlationId,
        capability: body.capability,
        expiresAt,
        integrity: expect.stringMatching(/^[\w-]{43}$/),
      });
      expect(held.ref).toBeNull();
      const refreshed = {
        ...session(tokenFor('ORG-A', ['SUPPLIER'])),
        accessTokenExpiresAt: Math.floor(expiresAt / 1000) + 600,
      };
      clock.mockReturnValue(expiresAt - 1);
      for (const updated of [
        receipt,
        { ...receipt, state: 'APPROVED', current: true },
        { ...receipt, state: 'APPROVED', supplierStatus: 'SUSPENDED', current: false },
      ]) {
        const { impl, seen } = gateway(200, updated);
        expect(await recoverQualificationSubmission(refreshed, supplierId, held.id, impl)).toEqual({
          kind: 'FOUND',
          receipt: updated,
        });
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({
          url: 'http://gateway.test:3000/v1/suppliers/SUP_1/qualifications/lookup',
          method: 'POST',
          cache: 'no-store',
          redirect: 'manual',
        });
        expect(seen[0]!.body).toEqual({ correlationId });
        const { headers } = seen[0]!;
        expect(headers.get('authorization')).toBe(`Bearer ${refreshed.accessToken}`);
        expect(headers.get('x-organization-id')).toBe('ORG-A');
        expect(headers.has('idempotency-key')).toBe(false);
      }
      const { impl, seen } = gateway(200, receipt);
      const late: typeof fetch = async (url, init) => {
        clock.mockReturnValue(expiresAt);
        return impl(url, init);
      };
      expect(await recoverQualificationSubmission(refreshed, supplierId, held.id, late)).toEqual(
        unavailable,
      );
      expect(await recoverQualificationSubmission(refreshed, supplierId, held.id, impl)).toEqual(
        unavailable,
      );
      expect(seen).toHaveLength(1);
      expect(mockRedis.set).toHaveBeenCalledTimes(1);
      expect(await tryReserve()).toEqual({ kind: 'HELD', reason: 'RECONCILE_ONLY', request: held });
      expect(await pending()).toEqual(held);
    } finally {
      clock.mockRestore();
    }
  });

  it('preserves an in-progress lookup across access renewal without extending either deadline', async () => {
    const start = Math.floor(Date.now() / 1000) * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const attempt = await reserve();
      const caller = { ...S, accessTokenExpiresAt: start / 1000 + 1 };
      const write = gateway(409, problem('CONFLICT', 'waiting'), { 'retry-after': '1' });
      const result = await submitQualification(caller, supplierId, body, async (url, init) => {
        clock.mockReturnValue(start + 1000);
        return write.impl(url, init);
      });
      expect(result.kind).toBe('IN_PROGRESS');
      expect(result.recoveryToken).toEqual(expect.any(String));
      expect(await settleUnresolved(attempt, 'UNRESOLVED')).toBe(true);
      const held = await pending();
      const { impl, seen } = gateway(200, receipt);
      expect(await recoverQualificationSubmission(caller, supplierId, held.id, impl)).toEqual(
        unavailable,
      );
      expect(seen).toEqual([]);
      const renewed = { ...S, accessTokenExpiresAt: start / 1000 + 3600 };
      expect(await recoverQualificationSubmission(renewed, supplierId, held.id, impl)).toEqual({
        kind: 'FOUND',
        receipt,
      });
      expect(seen[0]!.body).toEqual({ correlationId: result.correlationId });
      clock.mockReturnValue(start + 30 * 60_000);
      expect(
        await lookupQualificationSubmission(renewed, supplierId, result.recoveryToken, impl),
      ).toEqual(unavailable);
      expect(await recoverQualificationSubmission(renewed, supplierId, held.id, impl)).toEqual(
        unavailable,
      );
      expect(seen).toHaveLength(1);
      expect(await pending()).toEqual(held);
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects corrupt, altered, transplanted and unavailable recovery data locally', async () => {
    await dropBrowserReply();
    const held = await pending();
    const { impl, seen } = gateway(200, receipt);
    const [, raw] = mockRedis.set.mock.calls[0]!;
    const fields = JSON.parse(raw) as Record<string, unknown>;
    for (const invalid of [
      '{',
      JSON.stringify({ ...fields, capability: 'CONTRACTING' }),
      JSON.stringify({ ...fields, correlationId: 'f45ebbfe-d4ab-423e-906a-5295088e8cc8' }),
      JSON.stringify({ ...fields, evidence: [] }),
      JSON.stringify({ ...fields, expiresAt: Date.now() + 60 * 60_000 }),
    ]) {
      mockRedis.get.mockResolvedValueOnce(invalid);
      expect(await recoverQualificationSubmission(S, supplierId, held.id, impl)).toEqual(
        unavailable,
      );
    }
    mockRedis.get.mockRejectedValueOnce(new Error('unavailable'));
    expect(await recoverQualificationSubmission(S, supplierId, held.id, impl)).toEqual(unavailable);
    await releaseUnresolved(S, scope, releaseToken(S, scope, held));
    const next = await reserve();
    await settleUnresolved(next, 'UNRESOLVED');
    mockRedis.get.mockResolvedValueOnce(raw);
    expect(await recoverQualificationSubmission(S, supplierId, next.id, impl)).toEqual(unavailable);
    expect(seen).toEqual([]);
    expect((await pending()).id).toBe(next.id);
  });

  it('preserves the unknown outcome, signed lookup and hold if metadata storage fails', async () => {
    mockRedis.set.mockRejectedValueOnce(new Error('unavailable'));
    const { token } = await lostResponse();
    const held = await pending();
    const { impl, seen } = gateway(200, receipt);
    expect(await recoverQualificationSubmission(S, supplierId, held.id, impl)).toEqual(unavailable);
    expect(seen).toEqual([]);
    expect(await lookupQualificationSubmission(S, supplierId, token, impl)).toEqual({
      kind: 'FOUND',
      receipt,
    });
    expect(await pending()).toEqual(held);
  });

  it('uses the original correlation only in a fresh authenticated no-store POST and keeps the hold', async () => {
    const { token, correlationId } = await lostResponse();
    const before = await pending();
    const decoded = Buffer.from(token.split('.')[0]!, 'base64url').toString();
    expect(decoded).not.toContain('DOC_PRIVATE');
    expect(decoded).not.toContain(body.statement);
    const { impl, seen } = gateway(200, receipt, { 'cache-control': 'private, no-store' });
    expect(await lookupQualificationSubmission(S, supplierId, token, impl)).toEqual({
      kind: 'FOUND',
      receipt,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: 'POST',
      url: 'http://gateway.test:3000/v1/suppliers/SUP_1/qualifications/lookup',
      cache: 'no-store',
      redirect: 'manual',
    });
    expect(seen[0]!.body).toEqual({ correlationId });
    const { headers } = seen[0]!;
    expect(headers.get('authorization')).toBe(`Bearer ${S.accessToken}`);
    expect(headers.get('x-organization-id')).toBe('ORG-A');
    expect(headers.get('x-correlation-id')).toEqual(expect.any(String));
    expect(headers.get('x-correlation-id')).not.toBe(correlationId);
    expect(headers.has('idempotency-key')).toBe(false);
    expect(await pending()).toEqual(before);
  });

  it('re-reads eligibility on each lookup without releasing even an approved submission', async () => {
    const { token } = await lostResponse();
    const before = await pending();
    for (const change of [
      { state: 'APPROVED', current: true },
      { state: 'APPROVED', supplierStatus: 'SUSPENDED', current: false },
      { state: 'REJECTED', current: false },
    ]) {
      const updated = { ...receipt, ...change };
      const { impl, seen } = gateway(200, updated);
      expect(await lookupQualificationSubmission(S, supplierId, token, impl)).toEqual({
        kind: 'FOUND',
        receipt: updated,
      });
      expect(seen).toHaveLength(1);
      expect(await pending()).toEqual(before);
    }
  });

  it('refuses another person, login, organization, role, supplier or unsigned reference locally', async () => {
    const { token, correlationId } = await lostResponse();
    const held = await pending();
    const { impl, seen } = gateway(200, receipt);
    for (const caller of [
      { ...S, subject: 'user-2' },
      { ...S, csrfToken: 'another-login' },
      session(
        tokenFor('ORG-A', ['SUPPLIER'], undefined, { sub: S.subject, rasta_uid: 'USR_OTHER' }),
      ),
      session(tokenFor('ORG-A', ['SUPPLIER'], undefined, {})),
      { ...S, accessTokenExpiresAt: Math.floor(Date.now() / 1000) },
      { ...S, accessTokenExpiresAt: Number.NaN },
      { ...session(tokenFor('ORG-B', ['SUPPLIER'])), organizationId: 'ORG-B' },
      session(tokenFor('ORG-A', ['SUPPLIER', 'AUDITOR'])),
      session(tokenFor('ORG-A', ['SYSTEM_ADMIN'])),
    ]) {
      expect(await lookupQualificationSubmission(caller, supplierId, token, impl)).toEqual(
        unavailable,
      );
      expect(await recoverQualificationSubmission(caller, supplierId, held.id, impl)).toEqual(
        unavailable,
      );
    }
    for (const bad of [correlationId, 'form-key', token + 'x', { correlationId }, null]) {
      expect(await lookupQualificationSubmission(S, supplierId, bad, impl)).toEqual(unavailable);
      expect(await recoverQualificationSubmission(S, supplierId, bad, impl)).toEqual(unavailable);
    }
    expect(await lookupQualificationSubmission(S, 'SUP_2', token, impl)).toEqual(unavailable);
    expect(await recoverQualificationSubmission(S, 'SUP_2', held.id, impl)).toEqual(unavailable);
    expect(seen).toEqual([]);
  });

  it('refuses an in-flight attempt and an expired token even after access token renewal', async () => {
    const attempt = await reserve();
    const { recoveryToken } = await submitQualification(S, supplierId, body, gateway(504, {}).impl);
    expect(recoveryToken).toEqual(expect.any(String));
    const { impl, seen } = gateway(200, receipt);
    expect(await lookupQualificationSubmission(S, supplierId, recoveryToken, impl)).toEqual(
      unavailable,
    );
    expect(await recoverQualificationSubmission(S, supplierId, attempt.id, impl)).toEqual(
      unavailable,
    );
    await settleUnresolved(attempt, 'UNRESOLVED');
    const later = Date.now() + 31 * 60_000;
    const renewed = { ...S, accessTokenExpiresAt: Math.floor(later / 1000) + 600 };
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    try {
      expect((await pending()).inFlight).toBe(false);
      expect(await lookupQualificationSubmission(renewed, supplierId, recoveryToken, impl)).toEqual(
        unavailable,
      );
    } finally {
      clock.mockRestore();
    }
    expect(seen).toEqual([]);
  });

  it.each([
    [403, problem('FORBIDDEN', 'private')],
    [404, problem('NOT_FOUND', 'missing, foreign or ambiguous')],
    [503, receipt],
    [307, receipt],
    [200, [receipt, receipt]],
    [200, { ...receipt, supplierId: 'SUP_2' }],
    [200, { ...receipt, capability: 'CONTRACTING' }],
    [200, { ...receipt, id: ' ' }],
    [200, { ...receipt, submittedAt: '2026-02-31T12:00:00Z' }],
    [200, { ...receipt, state: 'UNKNOWN' }],
    [200, { ...receipt, supplierStatus: 'UNKNOWN' }],
    [200, { ...receipt, current: undefined }],
    [200, { ...receipt, current: true }],
    [200, { ...receipt, state: 'APPROVED' }],
    [200, { ...receipt, state: 'APPROVED', supplierStatus: 'SUSPENDED', current: true }],
    [200, { ...receipt, decisionNote: 'private' }],
  ] as const)('fails closed on a refusal or unsafe receipt #%#', async (status, answer) => {
    const { token } = await lostResponse();
    const before = await pending();
    const { impl, seen } = gateway(status, answer);
    expect(await lookupQualificationSubmission(S, supplierId, token, impl)).toEqual(unavailable);
    expect(seen.map((call) => call.url)).toEqual([
      'http://gateway.test:3000/v1/suppliers/SUP_1/qualifications/lookup',
    ]);
    expect(await recoverQualificationSubmission(S, supplierId, before.id, impl)).toEqual(
      unavailable,
    );
    expect(await pending()).toEqual(before);
  });

  it('does not bind a different request sharing the supplier slot', async () => {
    await reserve('متن دیگر');
    const result = await submitQualification(S, supplierId, body, gateway(504, {}).impl);
    expect(result).toEqual({ kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) });
    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it('discards a recovered receipt if the hold changes during the lookup', async () => {
    await dropBrowserReply();
    const held = await pending();
    const { impl, seen } = gateway(200, receipt);
    const late: typeof fetch = async (url, init) => {
      await releaseUnresolved(S, scope, releaseToken(S, scope, held));
      await settleUnresolved(await reserve(), 'UNRESOLVED');
      return impl(url, init);
    };
    expect(await recoverQualificationSubmission(S, supplierId, held.id, late)).toEqual(unavailable);
    const replacement = await pending();
    expect(replacement.id).not.toBe(held.id);
    expect(await recoverQualificationSubmission(S, supplierId, held.id, impl)).toEqual(unavailable);
    expect(await recoverQualificationSubmission(S, supplierId, replacement.id, impl)).toEqual(
      unavailable,
    );
    expect(seen).toHaveLength(1);
    expect(await pending()).toEqual(replacement);
  });

  it('discards a late reply if the hold was explicitly released and replaced', async () => {
    const { token } = await lostResponse();
    const release = releaseToken(S, scope, await pending());
    const { impl, seen } = gateway(200, receipt);
    const late: typeof fetch = async (url, init) => {
      await releaseUnresolved(S, scope, release);
      await settleUnresolved(await reserve(), 'UNRESOLVED');
      return impl(url, init);
    };
    expect(await lookupQualificationSubmission(S, supplierId, token, late)).toEqual(unavailable);
    expect(await lookupQualificationSubmission(S, supplierId, token, impl)).toEqual(unavailable);
    expect(seen).toHaveLength(1);
  });
});

describe('what is sent to the gateway', () => {
  const OK = { id: 'SUP_1' };
  const reviewerId = 'USR_REVIEWER';
  // A matching older review cannot confirm the latest command.
  const previous = {
    id: 'SSP_A',
    suspendedBy: reviewerId,
    reason: 'شکایت تکراری',
    suspendedAt: '2026-10-20T08:00:00.000Z',
    reinstatedBy: reviewerId,
    reinstatementNote: 'شکایت برطرف شد',
    reinstatedAt: '2026-10-21T08:00:00.000Z',
    open: false,
  };
  const opened = {
    id: 'SSP_B',
    suspendedBy: reviewerId,
    reason: 'شکایت تکراری',
    suspendedAt: '2026-10-22T08:00:00.000Z',
    reinstatedBy: null,
    reinstatementNote: null,
    reinstatedAt: null,
    open: true,
  };
  const lifted = {
    ...opened,
    suspendedBy: 'USR_OTHER',
    reinstatedBy: reviewerId,
    reinstatementNote: 'شکایت برطرف شد',
    reinstatedAt: '2026-10-23T08:00:00.000Z',
    open: false,
  };
  const suspended = { ...OK, status: 'SUSPENDED', suspensions: [previous, opened] };
  const active = { ...OK, status: 'ACTIVE', suspensions: [lifted, previous] };
  const reviewer = session(
    tokenFor('ORG-A', ['UNION_ADMIN'], undefined, { sub: S.subject, rasta_uid: reviewerId }),
  );
  const rejectionReason = 'دلیل کافی نیست';
  const decisionEvidence = (state: 'APPROVED' | 'REJECTED') => ({
    decidedBy: reviewerId,
    decidedAt: '2026-10-23T08:00:00.000Z',
    rejectionReason: state === 'APPROVED' ? null : rejectionReason,
    decisionNote: 'private',
  });

  const CALLS: readonly {
    name: string;
    path: string;
    body: unknown;
    decision?: 'APPROVED' | 'REJECTED';
    receipt?: typeof suspended | typeof active | typeof submitted;
    run: (impl: typeof fetch) => Promise<{ kind: string }>;
  }[] = [
    {
      name: 'register',
      path: '/v1/suppliers',
      body: { displayName: 'تعمیرگاه', capabilities: ['GOODS_SUPPLY'] },
      run: (impl) =>
        registerSupplier(S, { displayName: 'تعمیرگاه', capabilities: ['GOODS_SUPPLY'] }, impl),
    },
    {
      name: 'submit a qualification',
      receipt: submitted,
      path: '/v1/suppliers/SUP_1/qualifications',
      body: { capability: 'GOODS_SUPPLY', evidence: [{ documentId: 'DOC_1' }] },
      run: (impl) =>
        submitQualification(
          S,
          'SUP_1',
          { capability: 'GOODS_SUPPLY', evidence: [{ documentId: 'DOC_1' }] },
          impl,
        ),
    },
    {
      name: 'approve',
      decision: 'APPROVED',
      path: '/v1/suppliers/SUP_1/qualifications/QUA_1/approve',
      body: { note: 'خوب' },
      run: (impl) =>
        approveQualification(
          reviewer,
          'SUP_1',
          'QUA_1',
          { note: 'خوب' },
          withIndependentApplication(impl),
        ),
    },
    {
      name: 'reject',
      decision: 'REJECTED',
      path: '/v1/suppliers/SUP_1/qualifications/QUA_1/reject',
      body: { reason: rejectionReason },
      run: (impl) =>
        rejectQualification(
          reviewer,
          'SUP_1',
          'QUA_1',
          { reason: rejectionReason },
          withIndependentApplication(impl),
        ),
    },
    {
      name: 'suspend',
      receipt: suspended,
      path: '/v1/suppliers/SUP_1/suspend',
      body: { reason: 'شکایت تکراری', latestSuspensionId: 'SSP_A' },
      run: (impl) =>
        suspendSupplier(
          reviewer,
          'SUP_1',
          { reason: 'شکایت تکراری', latestSuspensionId: 'SSP_A' },
          impl,
        ),
    },
    {
      name: 'reinstate',
      receipt: active,
      path: '/v1/suppliers/SUP_1/reinstate',
      body: { reason: 'شکایت برطرف شد', suspensionId: 'SSP_B' },
      run: (impl) =>
        reinstateSupplier(
          reviewer,
          'SUP_1',
          { reason: 'شکایت برطرف شد', suspensionId: 'SSP_B' },
          impl,
        ),
    },
  ];

  const suspend = CALLS.find((call) => call.name === 'suspend')!;
  const reinstate = CALLS.find((call) => call.name === 'reinstate')!;
  it.each(CALLS)(
    '$name: POSTs the body to $path with the bearer token and no Idempotency-Key',
    async (call) => {
      const answer = call.decision
        ? { id: 'QUA_1', state: call.decision, ...decisionEvidence(call.decision) }
        : (call.receipt ?? { ...OK, organizationId: S.organizationId });
      const { impl, seen } = gateway(200, answer);
      const result = await call.run(impl);
      expect(result).toEqual({
        kind: 'CREATED',
        data: { id: answer.id },
        correlationId: expect.any(String),
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.url).toBe(`http://gateway.test:3000${call.path}`);
      expect(seen[0]!.method).toBe('POST');
      expect(seen[0]!.body).toEqual(call.body);
      const sender = call.decision || call === suspend || call === reinstate ? reviewer : S;
      expect(seen[0]!.headers.get('authorization')).toBe(`Bearer ${sender.accessToken}`);
      expect(seen[0]!.headers.has('idempotency-key')).toBe(false);
    },
  );

  const oldest = {
    ...previous,
    id: 'SSP_Z',
    suspendedAt: '2026-10-19T08:00:00.000Z',
    reinstatedAt: '2026-10-20T11:30:00.000+03:30',
  };
  it.each([
    { call: suspend, receipt: suspended, target: opened },
    { call: reinstate, receipt: active, target: lifted },
  ])('$call.name accepts shuffled, touching episodes', async ({ call, receipt, target }) => {
    const { impl, seen } = gateway(200, {
      ...receipt,
      suspensions: [target, oldest, { ...previous, reinstatedAt: target.suspendedAt }],
    });
    expect(await call.run(impl)).toEqual({
      kind: 'CREATED',
      data: OK,
      correlationId: expect.any(String),
    });
    expect(seen).toHaveLength(1);
  });

  it('uses the service id order for a zero-duration episode at the same instant', async () => {
    const instant = {
      ...previous,
      suspendedAt: opened.suspendedAt,
      reinstatedAt: opened.suspendedAt,
    };
    const { impl } = gateway(200, { ...suspended, suspensions: [opened, instant] });
    expect((await suspend.run(impl)).kind).toBe('CREATED');
  });

  it('accepts equal fractional boundaries in different zones and precisions', async () => {
    const { impl } = gateway(200, {
      ...active,
      suspensions: [
        { ...lifted, suspendedAt: '2026-10-22T08:00:00.00001Z' },
        { ...previous, reinstatedAt: '2026-10-22T11:30:00.000010+03:30' },
      ],
    });
    expect((await reinstate.run(impl)).kind).toBe('CREATED');
  });

  const overlapping = { ...oldest, reinstatedAt: '2026-10-20T11:30:00.001+03:30' };
  const intervening = { ...previous, id: 'SSP_X', suspendedAt: previous.reinstatedAt };
  const later = { ...lifted, id: 'SSP_C', suspendedAt: lifted.reinstatedAt };
  it.each<[string, typeof suspend, unknown]>([
    [
      'missing suspending reviewer',
      suspend,
      { ...suspended, suspensions: [previous, { ...opened, suspendedBy: undefined }] },
    ],
    [
      'login subject in place of suspending reviewer',
      suspend,
      { ...suspended, suspensions: [previous, { ...opened, suspendedBy: reviewer.subject }] },
    ],
    [
      'missing suspension reason',
      suspend,
      { ...suspended, suspensions: [previous, { ...opened, reason: undefined }] },
    ],
    [
      'padded suspension reason',
      suspend,
      { ...suspended, suspensions: [previous, { ...opened, reason: opened.reason + ' ' }] },
    ],
    [
      'open episode with a reinstating reviewer',
      suspend,
      { ...suspended, suspensions: [previous, { ...opened, reinstatedBy: reviewerId }] },
    ],
    [
      'open episode with a reinstatement note',
      suspend,
      {
        ...suspended,
        suspensions: [previous, { ...opened, reinstatementNote: lifted.reinstatementNote }],
      },
    ],
    [
      'missing reinstating reviewer',
      reinstate,
      { ...active, suspensions: [previous, { ...lifted, reinstatedBy: null }] },
    ],
    [
      'login subject in place of reinstating reviewer',
      reinstate,
      { ...active, suspensions: [previous, { ...lifted, reinstatedBy: reviewer.subject }] },
    ],
    [
      'absent reinstatement note',
      reinstate,
      { ...active, suspensions: [previous, { ...lifted, reinstatementNote: null }] },
    ],
    [
      'padded reinstatement note',
      reinstate,
      {
        ...active,
        suspensions: [previous, { ...lifted, reinstatementNote: lifted.reinstatementNote + ' ' }],
      },
    ],
    [
      'sub-millisecond overlap',
      suspend,
      {
        ...suspended,
        suspensions: [{ ...previous, reinstatedAt: '2026-10-22T08:00:00.000001Z' }, opened],
      },
    ],
    [
      'overlap before the baseline',
      suspend,
      { ...suspended, suspensions: [previous, opened, overlapping] },
    ],
    [
      'overlap before the lifted episode',
      reinstate,
      { ...active, suspensions: [overlapping, lifted, previous] },
    ],
    ['substituted supplier', suspend, { ...suspended, id: 'SUP_2' }],
    ['wrong status', suspend, { ...suspended, status: 'ACTIVE' }],
    ['id alone', suspend, OK],
    ['empty history', suspend, { ...suspended, suspensions: [] }],
    ['missing baseline', suspend, { ...suspended, suspensions: [opened] }],
    ['no open episode', suspend, { ...suspended, suspensions: [previous, lifted] }],
    ['reopened baseline', suspend, { ...suspended, suspensions: [{ ...opened, id: previous.id }] }],
    [
      'blank episode id',
      suspend,
      { ...suspended, suspensions: [previous, { ...opened, id: ' ' }] },
    ],
    [
      'open episode with lift time',
      suspend,
      { ...suspended, suspensions: [previous, { ...lifted, open: true }] },
    ],
    [
      'two open episodes',
      suspend,
      { ...suspended, suspensions: [previous, opened, { ...opened, id: 'SSP_C' }] },
    ],
    [
      'intervening suspension',
      suspend,
      { ...suspended, suspensions: [previous, intervening, opened] },
    ],
    ['later closed episode', suspend, { ...suspended, suspensions: [previous, opened, later] }],
    [
      'duplicate baseline id',
      suspend,
      { ...suspended, suspensions: [previous, { ...opened, id: previous.id }] },
    ],
    [
      'open episode predates baseline',
      suspend,
      {
        ...suspended,
        suspensions: [previous, { ...opened, suspendedAt: '2026-10-19T08:00:00.000Z' }],
      },
    ],
    [
      'malformed start time',
      suspend,
      { ...suspended, suspensions: [previous, { ...opened, suspendedAt: 'invalid' }] },
    ],
    ['substituted supplier', reinstate, { ...active, id: 'SUP_2' }],
    ['wrong status', reinstate, { ...active, status: 'SUSPENDED' }],
    ['id alone', reinstate, OK],
    ['missing target', reinstate, { ...active, suspensions: [previous] }],
    ['target still open', reinstate, { ...active, suspensions: [previous, opened] }],
    [
      'missing lift time',
      reinstate,
      { ...active, suspensions: [previous, { ...opened, open: false }] },
    ],
    [
      'lift before suspension',
      reinstate,
      { ...active, suspensions: [{ ...lifted, reinstatedAt: previous.reinstatedAt }] },
    ],
    ['duplicate target', reinstate, { ...active, suspensions: [lifted, lifted] }],
    [
      'another open episode',
      reinstate,
      { ...active, suspensions: [lifted, { ...opened, id: 'SSP_C' }] },
    ],
    ['another episode already lifted', reinstate, { ...active, suspensions: [lifted, later] }],
  ])(
    'ambiguous episode receipt %s stays unconfirmed without retry (#%#)',
    async (_label, call, answer) => {
      const { impl, seen } = gateway(200, answer);
      expect(await call.run(impl)).toEqual({
        kind: 'UNKNOWN_OUTCOME',
        correlationId: expect.any(String),
      });
      expect(seen).toHaveLength(1);
    },
  );

  it('confirms a first suspension only when the new episode stands alone', async () => {
    const body = { reason: 'شکایت تکراری', latestSuspensionId: null };
    const first = gateway(200, { ...suspended, suspensions: [opened] });
    expect(await suspendSupplier(reviewer, OK.id, body, first.impl)).toEqual({
      kind: 'CREATED',
      data: OK,
      correlationId: expect.any(String),
    });
    const stale = gateway(200, suspended);
    expect((await suspendSupplier(reviewer, OK.id, body, stale.impl)).kind).toBe('UNKNOWN_OUTCOME');
  });

  it('cannot confirm a suspension using a login subject without a platform identity', async () => {
    const caller = session(tokenFor('ORG-A', ['UNION_ADMIN'], undefined, { sub: S.subject }));
    const { impl, seen } = gateway(200, {
      ...suspended,
      suspensions: [{ ...opened, suspendedBy: caller.subject }],
    });
    const body = { reason: opened.reason, latestSuspensionId: null };
    expect(await suspendSupplier(caller, OK.id, body, impl)).toEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: expect.any(String),
    });
    expect(seen).toHaveLength(1);
  });

  for (const { name, decision, run } of CALLS) {
    if (!decision) continue;
    const reversed = decision === 'APPROVED' ? 'REJECTED' : 'APPROVED';
    it.each([
      { id: 'QUA_2', state: decision },
      { id: 'QUA_2', state: reversed },
      { id: 'QUA_1', state: reversed },
      { id: 'QUA_1', state: 'SUBMITTED' },
      { id: 'QUA_1' },
      { id: '', state: decision },
      { id: '   ', state: decision },
      { id: ' QUA_1 ', state: decision },
    ])(`${name}: leaves a mismatched decision %j unconfirmed without retry`, async (answer) => {
      const { impl, seen } = gateway(200, { ...decisionEvidence(decision), ...answer });
      expect(await run(impl)).toEqual({
        kind: 'UNKNOWN_OUTCOME',
        correlationId: expect.any(String),
      });
      expect(seen).toHaveLength(1);
    });

    it.each([
      ['missing reviewer', { decidedBy: undefined }],
      ['null reviewer', { decidedBy: null }],
      ['different reviewer', { decidedBy: 'USR_OTHER' }],
      ['login subject', { decidedBy: reviewer.subject }],
      ['missing timestamp', { decidedAt: undefined }],
      ['null timestamp', { decidedAt: null }],
      ['invalid timestamp', { decidedAt: 'invalid' }],
      ['local timestamp', { decidedAt: '2026-10-23T08:00:00' }],
      ['missing reason', { rejectionReason: undefined }],
      ['unexpected reason', { rejectionReason: decision === 'APPROVED' ? rejectionReason : null }],
      ['altered reason', { rejectionReason: `${rejectionReason} ` }],
    ] as const)(
      `${name}: leaves a decision with %s unconfirmed without retry`,
      async (_, change) => {
        const { impl, seen } = gateway(200, {
          id: 'QUA_1',
          state: decision,
          ...decisionEvidence(decision),
          ...change,
        });
        expect(await run(impl)).toEqual({
          kind: 'UNKNOWN_OUTCOME',
          correlationId: expect.any(String),
        });
        expect(seen).toHaveLength(1);
      },
    );
  }

  it('cannot confirm a blank qualification even if the answer echoes it', async () => {
    // Exercise the receipt check independently. The real preflight also refuses a blank ID.
    jest
      .mocked(checkQualificationDecision)
      .mockResolvedValueOnce({ kind: 'ALLOWED', correlationId: 'read' });
    const { impl } = gateway(200, {
      id: '   ',
      state: 'APPROVED',
      ...decisionEvidence('APPROVED'),
    });
    expect((await approveQualification(reviewer, 'SUP_1', '   ', {}, impl)).kind).toBe(
      'UNKNOWN_OUTCOME',
    );
  });

  it('refuses malformed path identifiers before sending a supplier-commands request', async () => {
    const { impl, seen } = gateway(200, { id: 'a/b', state: 'APPROVED' });
    expect((await approveQualification(S, '../x?y', 'a/b', {}, impl)).kind).toBe('FORBIDDEN');
    expect(seen).toEqual([]);
  });

  it.each(CALLS)(
    '$name: a 2xx that is not a supplier answer is unconfirmed, not saved',
    async (call) => {
      const { impl } = gateway(200, { unexpected: true });
      expect((await call.run(impl)).kind).toBe('UNKNOWN_OUTCOME');
    },
  );

  it.each(CALLS)('$name: a 504, a 503 and a 500 are all unconfirmed (FU-189)', async (call) => {
    // The writer's answer: a 5xx body is not read, carries no proof, and may come
    // after the commit — so none of them is ever "nothing changed".
    for (const answer of [
      gateway(504, problem('UPSTREAM_TIMEOUT', 'slow')),
      gateway(503, problem('UPSTREAM_UNAVAILABLE', 'down')),
      gateway(500, problem('INTERNAL_ERROR', 'boom')),
    ]) {
      expect(await call.run(answer.impl)).toEqual({
        kind: 'UNKNOWN_OUTCOME',
        correlationId: expect.any(String),
      });
    }
  });

  it.each(CALLS)('$name: a 401 or 429 carries the documented code it came with', async (call) => {
    expect(await call.run(gateway(401, problem('TOKEN_EXPIRED', 'expired')).impl)).toMatchObject({
      kind: 'UNAVAILABLE',
      status: 401,
      code: 'TOKEN_EXPIRED',
    });
    expect(
      await call.run(gateway(429, problem('RATE_LIMIT_EXCEEDED', 'slow down')).impl),
    ).toMatchObject({ kind: 'UNAVAILABLE', status: 429, code: 'RATE_LIMIT_EXCEEDED' });
  });

  it.each(CALLS)('$name: a dropped connection is unconfirmed', async (call) => {
    const impl = (async () => {
      throw new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } });
    }) as typeof fetch;
    expect((await call.run(impl)).kind).toBe('UNKNOWN_OUTCOME');
  });

  it.each(CALLS)('$name: 403 and 404 are their own outcomes', async (call) => {
    expect((await call.run(gateway(403, problem('FORBIDDEN', 'no')).impl)).kind).toBe('FORBIDDEN');
    expect((await call.run(gateway(404, problem('NOT_FOUND', 'none')).impl)).kind).toBe(
      'NOT_FOUND',
    );
  });
});

describe('what the service says, in fixed Persian words', () => {
  const run = (status: number, body: unknown) =>
    registerSupplier(
      S,
      { displayName: 'x', capabilities: ['GOODS_SUPPLY'] },
      gateway(status, body).impl,
    );

  it('says a second registration (409 ALREADY_EXISTS) in its own words, never the service’s', async () => {
    const result = await run(409, problem('ALREADY_EXISTS', 'Supplier already exists'));
    expect(result).toMatchObject({ kind: 'INVALID', message: ALREADY_REGISTERED_MESSAGE });
    expect(JSON.stringify(result)).not.toContain('already exists');
  });

  it('puts a 400 on the field the service named, and never shows an unknown sentence', async () => {
    const result = await run(
      400,
      problem('VALIDATION_FAILED', 'Request validation failed', [
        { path: 'displayName', message: 'String must contain at least 2 character(s)' },
        { path: 'capabilities', message: 'A capability may be claimed only once' },
        { path: 'something.else', message: 'secret <b>text</b>' },
      ]),
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      fieldErrors: {
        // A closed, number-only pattern the shared mapper renders itself (write.ts COMMON_PATTERNS);
        // the sentence the service sent is not shown.
        displayName: 'این متن دست‌کم ۲ نویسه باشد',
        capabilities: 'هر دسته را فقط یک بار بنویسید',
      },
      message: INVALID_INPUT_MESSAGE,
    });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('puts an evidence problem on the evidence field wherever in the list it is', async () => {
    const { impl } = gateway(
      400,
      problem('VALIDATION_FAILED', 'Request validation failed', [
        { path: 'evidence.3.documentId', message: 'Contains unsupported characters' },
        { path: 'evidence', message: 'The same document may be attached only once' },
      ]),
    );
    const result = await submitQualification(
      S,
      'SUP_1',
      { capability: 'GOODS_SUPPLY', evidence: [] },
      impl,
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      fieldErrors: { evidence: 'این فیلد نویسه کنترلی یا پنهان نمی‌پذیرد' },
      message: null,
    });
  });

  it.each([
    'A qualification for GOODS_SUPPLY is already awaiting a decision',
    'This supplier is already qualified for GOODS_SUPPLY',
    'A qualification for GOODS_SUPPLY already exists for this supplier',
    'Qualification QUA_1 was already approved and cannot be decided again',
    'Qualification QUA_1 was already rejected and cannot be decided again',
    'Qualification QUA_1 cannot move from APPROVED to REJECTED',
    'Qualification QUA_1 was decided by somebody else first',
    'Supplier SUP_1 is already suspended',
    'Supplier SUP_1 is not suspended',
    'Supplier SUP_1 was suspended by somebody else first',
    'Supplier SUP_1 was reinstated by somebody else first',
  ])('says the 422 rule “%s” as a stale record', async (sentence) => {
    const result = await run(422, problem('BUSINESS_RULE_VIOLATION', sentence));
    expect(result).toMatchObject({ kind: 'INVALID', message: STALE_MESSAGE });
  });

  it.each([
    ['suspend', 'latestSuspensionId'],
    ['reinstate', 'suspensionId'],
  ])(
    'says a %s whose episode moved on (409 SUSPENSION_EPISODE_CHANGED) as a stale record',
    async (verb, path) => {
      const { impl } = gateway(
        409,
        problem('OPTIMISTIC_LOCK_FAILED', 'The supplier’s suspension history changed', [
          {
            path,
            message: 'This suspension is not open any more',
            code: 'SUSPENSION_EPISODE_CHANGED',
          },
        ]),
      );
      const result =
        verb === 'suspend'
          ? await suspendSupplier(
              S,
              'SUP_1',
              { reason: 'شکایت تکراری', latestSuspensionId: null },
              impl,
            )
          : await reinstateSupplier(
              S,
              'SUP_1',
              { reason: 'شکایت برطرف شد', suspensionId: 'SSP_A' },
              impl,
            );
      expect(result).toEqual({
        kind: 'INVALID',
        fieldErrors: {},
        message: STALE_MESSAGE,
        correlationId: expect.any(String),
      });
    },
  );

  it('says a 422 it does not know by its code, in fixed words', async () => {
    const result = await run(
      422,
      problem('BUSINESS_RULE_VIOLATION', 'A rule nobody wrote down yet'),
    );
    expect(result).toMatchObject({ kind: 'INVALID', message: BUSINESS_RULE_MESSAGE });
    expect(JSON.stringify(result)).not.toContain('nobody');
  });
});
