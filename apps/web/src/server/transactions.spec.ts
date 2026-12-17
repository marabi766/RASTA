/**
 * @jest-environment node
 */
import { invalidAmounts, validAmounts } from '@/test/finance-amounts';
import { EMPTY_DISPUTE_FORM } from '@/lib/transaction-dispute-fields';

import {
  DISPUTE_COMMAND_TABLE,
  DISPUTE_FIELD_MAPPING,
  TRANSACTION_SCHEMA,
  disputeCommandsFor,
  disputeFormValues,
  fetchTransaction,
  issueDisputeCommand,
  parseDisputeCommand,
} from './transactions';
import { disputePartyTag } from './dispute-replay';
import { tokenAuthority } from './realm-roles';
import type { WebSession } from './session';
import { pinnedTokens } from '@/test/session-token';
import { actingAccessToken } from '@/test/session-token';

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG-DEH-0001', ['ORGANIZATION_ADMIN']);

/**
 * One transaction and its dispute commands: the reader refuses an answer that
 * omits what it renders, the form becomes exactly the body each `.strict()` DTO
 * takes, and every way the service can answer lands on a fixed Persian outcome.
 * The copies of the service's rules are pinned in `transactions.contract.spec.ts`.
 */

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

const SESSION = { accessToken: ACCESS_TOKEN_VALUE, organizationId: 'ORG-DEH-0001' } as WebSession;
const SUBMISSION = 'sub_AAAAAAAAAAAAAAAAAAAA';
const TXN = 'TXN_00000000000000000000000001';

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function problem(status: number, code: string, message: string, details?: unknown[]) {
  return jsonResponse(status, {
    code,
    message,
    correlationId: 'corr-1',
    ...(details ? { details } : {}),
  });
}

const MAX_MINOR = '9223372036854775807';
const OVERFLOW = '9223372036854775808';

/** What `toTransactionDetailView` sends, every field present. */
const WIRE = {
  id: TXN,
  organizationId: 'ORG-DEH-0001',
  counterpartyOrganizationId: 'ORG-DEH-0002',
  transactionType: 'PROCUREMENT_ORDER',
  businessLine: null,
  status: 'HELD',
  grossAmountMinor: MAX_MINOR,
  commissionAmountMinor: '0',
  netAmountMinor: MAX_MINOR,
  currency: 'IRR',
  occurredAt: '2026-10-01T08:00:00.000Z',
  sourceType: 'E2E',
  sourceReference: 'ref-1',
  disputedAt: null,
  disputeReason: null,
  disputeResolvedAt: null,
  disputeResolution: null,
  disputeId: null,
  resolvedDisputeId: null,
  settledAt: null,
  failureReason: null,
  createdAt: '2026-10-01T08:00:01.000Z',
  createdBy: 'USR-SEED-DEHYARI-ADMIN',
  legs: [],
  commission: null,
  settlement: null,
};

const fetchMock = jest.fn();
beforeEach(() => {
  fetchMock.mockReset();
  global.fetch = fetchMock as unknown as typeof fetch;
});

async function read(body: unknown, status = 200, session = SESSION) {
  fetchMock.mockResolvedValueOnce(jsonResponse(status, body));
  return fetchTransaction(session, TXN);
}

describe('reading one transaction', () => {
  it.each(invalidAmounts)('rejects invalid transaction money %#', async (amounts) => {
    expect((await read({ ...WIRE, ...amounts })).kind).toBe('MALFORMED');
  });

  it.each(validAmounts)(
    'checks transaction detail amounts at storage boundary %#',
    async (amounts) => {
      const result = await read({ ...WIRE, ...amounts });
      if (amounts.netAmountMinor.startsWith('-')) {
        expect(result.kind).toBe('MALFORMED');
      } else {
        expect(result).toMatchObject({ kind: 'OK', data: amounts });
      }
    },
  );

  it('checks both dimensions even for a pinned payer in a parts-only deployment', async () => {
    const original = process.env.RASTA_PROVINCE_PROFILE;
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
    try {
      await jest.isolateModulesAsync(async () => {
        const portal = jest.requireActual<typeof import('./transactions')>('./transactions');
        const viewer = { roles: ['ORGANIZATION_ADMIN'], organizationId: WIRE.organizationId };
        for (const [transactionType, businessLine] of [
          ['MAINTENANCE_SERVICE', null],
          ['UNKNOWN', 'PARTS'],
          ['PROCUREMENT_ORDER', null],
          ['MARKETPLACE_ORDER', 'INSURANCE'],
          ['MARKETPLACE_ORDER', 'PROCUREMENT'],
          ['WALLET_TOP_UP', 'UNKNOWN'],
          ['WALLET_TOP_UP', 'INSURANCE'],
        ] as const) {
          const wire = { ...WIRE, transactionType, businessLine };
          fetchMock.mockResolvedValueOnce(jsonResponse(200, wire));
          expect(await portal.fetchTransaction(SESSION, TXN)).toEqual({
            kind: 'MALFORMED',
            correlationId: expect.any(String),
          });
          expect(portal.disputeCommandsFor(wire, viewer)).toEqual([]);
        }
        for (const [transactionType, businessLine] of [
          ['MARKETPLACE_ORDER', 'PARTS'],
          ['MARKETPLACE_ORDER', null],
          ['WALLET_TOP_UP', null],
        ] as const) {
          fetchMock.mockResolvedValueOnce(
            jsonResponse(200, { ...WIRE, transactionType, businessLine }),
          );
          expect(await portal.fetchTransaction(SESSION, TXN)).toMatchObject({
            kind: 'OK',
            data: { transactionType, businessLine },
          });
        }
      });
    } finally {
      if (original === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
      else process.env.RASTA_PROVINCE_PROFILE = original;
    }
  });

  it('admits a procurement line when confidential RFQ is enabled', async () => {
    expect(await read({ ...WIRE, businessLine: 'PROCUREMENT' })).toMatchObject({ kind: 'OK' });
  });
  const other = 'ORG-TEST-C';
  const union = {
    ...SESSION,
    organizationId: other,
    accessToken: actingAccessToken(other, ['UNION_ADMIN']),
  };
  const platform = {
    ...union,
    accessToken: actingAccessToken(other, ['OPERATOR'], {
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    }),
  };
  const switchedToken = actingAccessToken(WIRE.organizationId, [], {
    org_ids: [WIRE.organizationId, other],
    org_roles: [`${WIRE.organizationId}:UNION_ADMIN`, `${other}:ORGANIZATION_ADMIN`],
  });

  it.each([
    ['no pin', { ...platform, organizationId: null }],
    ['revoked pin', { ...SESSION, accessToken: union.accessToken }],
    ['operator', { ...SESSION, accessToken: actingAccessToken(WIRE.organizationId) }],
    [
      'auditor veto',
      {
        ...SESSION,
        accessToken: actingAccessToken(WIRE.organizationId, ['AUDITOR', 'ORGANIZATION_ADMIN'], {
          realm_access: { roles: ['SYSTEM_ADMIN'] },
        }),
      },
    ],
  ] as const)('does not send credentials for %s', async (_reason, session) => {
    await expect(fetchTransaction(session, TXN)).resolves.toEqual({ kind: 'FORBIDDEN' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([WIRE.counterpartyOrganizationId, null])(
    'rejects a foreign payer with payee %s even if the active organization is privileged',
    async (counterpartyOrganizationId) => {
      const session = { ...SESSION, organizationId: other, accessToken: switchedToken };
      expect(await read({ ...WIRE, counterpartyOrganizationId }, 200, session)).toEqual({
        kind: 'NOT_FOUND',
      });
      expect(fetchMock.mock.calls[0]?.[1].headers['x-organization-id']).toBe(other);
    },
  );

  it('lets the pinned payee see a provisional net without treating it as settlement', async () => {
    const payee = WIRE.counterpartyOrganizationId;
    const session = {
      ...SESSION,
      organizationId: payee,
      accessToken: actingAccessToken(payee, ['ORGANIZATION_ADMIN']),
    };
    expect(await read({ ...WIRE, netAmountMinor: '0' }, 200, session)).toMatchObject({
      kind: 'OK',
      data: { id: TXN, netAmountMinor: '0', status: 'HELD', settlement: null },
    });
  });

  it.each([
    ['payer', SESSION],
    ['union', union],
    ['platform', platform],
  ] as const)('checks the requested object and amount even for %s', async (_role, session) => {
    expect(await read(WIRE, 200, session)).toMatchObject({ kind: 'OK', data: { id: TXN } });
    for (const change of [
      { id: 'TXN-OTHER' },
      { organizationId: '' },
      { counterpartyOrganizationId: 'invalid' },
      { netAmountMinor: OVERFLOW },
    ]) {
      expect(await read({ ...WIRE, ...change }, 200, session)).toEqual({
        kind: 'MALFORMED',
        correlationId: expect.any(String),
      });
    }
  });

  it('asks the gateway for exactly this transaction, with the session token', async () => {
    await read(WIRE);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://gateway.test:3000/v1/transactions/${TXN}`);
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${ACCESS_TOKEN_VALUE}`,
    );
  });

  it('rejects a path disguised as a transaction id before sending the credential', async () => {
    await expect(fetchTransaction(SESSION, '../wallets/me')).resolves.toEqual({
      kind: 'FORBIDDEN',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // #824 r1, F2: dropped here, every HELD read as proven escrow.
  it.each([[true], [false]])('keeps heldProven %s as the API sent it', async (heldProven) => {
    const result = await read({ ...WIRE, heldProven });
    expect(result).toMatchObject({ kind: 'OK', data: { heldProven } });
  });

  describe.each(['SETTLED', 'PARTIALLY_REVERSED', 'REVERSED'])(
    '%s retains the original settlement',
    (status) => {
      const settledAt = '2026-10-01T09:00:00.000Z';
      const settled = { ...WIRE, status, settledAt };

      it.each([
        ['0', MAX_MINOR],
        ['1', '9223372036854775806'],
        [MAX_MINOR, '0'],
      ])(
        'preserves exact amounts at BIGINT max with commission %s',
        async (commissionAmountMinor, netAmountMinor) => {
          const amounts = { grossAmountMinor: MAX_MINOR, commissionAmountMinor, netAmountMinor };
          expect(await read({ ...settled, ...amounts })).toMatchObject({
            kind: 'OK',
            data: { status, settledAt, ...amounts },
          });
        },
      );

      it.each([null, '2026-10-01T09:00:00', '2026-02-30T09:00:00Z'])(
        'rejects invalid settledAt %s even with balanced amounts',
        async (value) => {
          expect(await read({ ...settled, settledAt: value })).toEqual({
            kind: 'MALFORMED',
            correlationId: expect.any(String),
          });
        },
      );

      it.each(['9223372036854775805', MAX_MINOR, '1e3'])(
        'rejects inconsistent or malformed net %s with a valid instant',
        async (netAmountMinor) => {
          expect(await read({ ...settled, commissionAmountMinor: '1', netAmountMinor })).toEqual({
            kind: 'MALFORMED',
            correlationId: expect.any(String),
          });
        },
      );
    },
  );

  it('allows a provisional zero net before settlement', async () => {
    expect(await read({ ...WIRE, grossAmountMinor: '1', netAmountMinor: '0' })).toMatchObject({
      kind: 'OK',
      data: { status: 'HELD', netAmountMinor: '0' },
    });
  });

  it.each([
    ['grossAmountMinor', '0'],
    ['grossAmountMinor', '00'],
    ['grossAmountMinor', '-1'],
    ['commissionAmountMinor', '-1'],
    ['netAmountMinor', '-1'],
    ['grossAmountMinor', OVERFLOW],
    ['commissionAmountMinor', OVERFLOW],
    ['netAmountMinor', OVERFLOW],
    ['commissionAmountMinor', '1.5'],
    ['netAmountMinor', '9'.repeat(1000)],
  ])('rejects invalid %s without disclosing the reply (case %#)', async (field, value) => {
    expect(await read({ ...WIRE, [field]: value })).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it('rejects commission one unit above gross even before settlement', async () => {
    expect(
      await read({
        ...WIRE,
        grossAmountMinor: '9223372036854775806',
        commissionAmountMinor: MAX_MINOR,
        netAmountMinor: '0',
      }),
    ).toMatchObject({ kind: 'MALFORMED' });
  });

  it('drops what nothing renders — the creator, the legs and the commission', async () => {
    const result = await read(WIRE);
    const data = (result as { data: Record<string, unknown> }).data;
    expect(data).not.toHaveProperty('createdBy');
    expect(data).not.toHaveProperty('legs');
    expect(data).not.toHaveProperty('commission');
  });

  // heldProven alone may be absent, from an older service: it then proves nothing (`labels.ts`).
  const REQUIRED = Object.keys(TRANSACTION_SCHEMA.shape).filter((field) => field !== 'heldProven');

  it.each(REQUIRED)(
    'answers MALFORMED when the required field `%s` is omitted, never a default',
    async (field) => {
      const rest: Record<string, unknown> = { ...WIRE };
      delete rest[field];
      expect(await read(rest)).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
    },
  );

  it('accepts an explicit null wherever the service types the field nullable', async () => {
    const result = await read({
      ...WIRE,
      counterpartyOrganizationId: null,
      sourceType: null,
      sourceReference: null,
      disputedAt: null,
      disputeReason: null,
      settledAt: null,
      failureReason: null,
      settlement: null,
    });
    expect(result.kind).toBe('OK');
  });

  it.each([
    ['status', null],
    ['organizationId', null],
    ['grossAmountMinor', 12],
    ['grossAmountMinor', '12.5'],
    ['netAmountMinor', '1e3'],
    ['occurredAt', 'not a date'],
    ['occurredAt', '2026-10-01'],
    ['disputedAt', '2026-10-01T08:00:00'],
    ['settlement', { id: 'SET_1' }],
  ])('answers MALFORMED for `%s` = %j', async (field, value) => {
    expect((await read({ ...WIRE, [field]: value })).kind).toBe('MALFORMED');
  });

  it('reads a dispute exactly as sent', async () => {
    const result = await read({
      ...WIRE,
      status: 'DISPUTED',
      disputedAt: '2026-10-02T09:00:00.000Z',
      disputeReason: 'کالا تحویل نشده و پاسخی هم نیامده است',
    });
    expect(result).toMatchObject({
      kind: 'OK',
      data: {
        status: 'DISPUTED',
        disputedAt: '2026-10-02T09:00:00.000Z',
        disputeReason: 'کالا تحویل نشده و پاسخی هم نیامده است',
      },
    });
  });

  it.each([
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
  ])('reads %i as %s', async (status, kind) => {
    fetchMock.mockResolvedValueOnce(problem(status, 'X', 'Transaction TXN_1 not found'));
    expect((await fetchTransaction(SESSION, TXN)).kind).toBe(kind);
  });

  it('reads an outage as UNAVAILABLE with its status', async () => {
    fetchMock.mockResolvedValueOnce(problem(503, 'UPSTREAM_UNAVAILABLE', 'down'));
    expect(await fetchTransaction(SESSION, TXN)).toMatchObject({
      kind: 'UNAVAILABLE',
      status: 503,
    });
  });
});

describe('which commands are offered', () => {
  const PAYER = 'ORG-DEH-0001';
  const PAYEE = 'ORG-DEH-0002';
  const tx = (status: string, transactionType = 'PROCUREMENT_ORDER') => ({
    status,
    organizationId: PAYER,
    transactionType,
    businessLine: null,
    sourceType: transactionType === 'MARKETPLACE_ORDER' ? 'ORDER' : null,
    sourceReference: transactionType === 'MARKETPLACE_ORDER' ? 'ORD_1' : null,
    disputeId: status === 'DISPUTED' ? 'TXD_A' : null,
  });

  it('offers the payer’s administrator a dispute from HELD and PENDING_SETTLEMENT only', () => {
    const viewer = { roles: ['ORGANIZATION_ADMIN'], organizationId: PAYER };
    expect(disputeCommandsFor(tx('HELD'), viewer)).toEqual(['DISPUTE']);
    expect(disputeCommandsFor(tx('PENDING_SETTLEMENT'), viewer)).toEqual(['DISPUTE']);
    for (const status of ['CREATED', 'DISPUTED', 'SETTLED', 'REFUNDED', 'CANCELLED', 'FAILED']) {
      expect(disputeCommandsFor(tx(status), viewer)).toEqual([]);
    }
  });

  it('never offers the payee’s administrator a dispute — the service refuses it 403', () => {
    const viewer = { roles: ['ORGANIZATION_ADMIN'], organizationId: PAYEE };
    expect(disputeCommandsFor(tx('HELD'), viewer)).toEqual([]);
  });

  it('never offers an organization administrator the resolution', () => {
    const viewer = { roles: ['ORGANIZATION_ADMIN'], organizationId: PAYER };
    expect(disputeCommandsFor(tx('DISPUTED'), viewer)).toEqual([]);
  });

  it.each(['SYSTEM_ADMIN', 'UNION_ADMIN'])(
    'offers %s the resolution of a disputed transaction, and a dispute of anyone’s',
    (role) => {
      const viewer = { roles: [role], organizationId: 'ORG-UNION-YAZD' };
      expect(disputeCommandsFor(tx('DISPUTED'), viewer)).toEqual(['RESOLVE_DISPUTE']);
      expect(disputeCommandsFor(tx('HELD'), viewer)).toEqual(['DISPUTE']);
    },
  );

  it('offers no resolution for a disputed view that names no dispute: there is nothing to bind it to (D-053)', () => {
    const viewer = { roles: ['UNION_ADMIN'], organizationId: 'ORG-UNION-YAZD' };
    expect(disputeCommandsFor({ ...tx('DISPUTED'), disputeId: null }, viewer)).toEqual([]);
  });

  it.each(['PROCUREMENT_USER', 'FLEET_MANAGER', 'SUPPLIER', 'OPERATOR', 'DRIVER'])(
    'offers %s nothing — the route’s @Roles does not admit it',
    (role) => {
      const viewer = { roles: [role], organizationId: PAYER };
      expect(disputeCommandsFor(tx('HELD'), viewer)).toEqual([]);
      expect(disputeCommandsFor(tx('DISPUTED'), viewer)).toEqual([]);
    },
  );

  it('offers AUDITOR nothing, even alongside an admin role', () => {
    for (const role of ['ORGANIZATION_ADMIN', 'SYSTEM_ADMIN', 'UNION_ADMIN']) {
      const viewer = { roles: ['AUDITOR', role], organizationId: PAYER };
      expect(disputeCommandsFor(tx('HELD'), viewer)).toEqual([]);
      expect(disputeCommandsFor(tx('DISPUTED'), viewer)).toEqual([]);
    }
  });

  it('offers nothing when the roles could not be read', () => {
    expect(disputeCommandsFor(tx('HELD'), { roles: null, organizationId: PAYER })).toEqual([]);
  });

  it('offers nothing on a marketplace order’s transaction, to anyone (Q-138)', () => {
    for (const roles of [['ORGANIZATION_ADMIN'], ['SYSTEM_ADMIN'], ['UNION_ADMIN']]) {
      const viewer = { roles, organizationId: PAYER };
      expect(disputeCommandsFor(tx('HELD', 'MARKETPLACE_ORDER'), viewer)).toEqual([]);
      expect(disputeCommandsFor(tx('DISPUTED', 'MARKETPLACE_ORDER'), viewer)).toEqual([]);
    }
  });
});

describe('which commands are offered, from the token the service will see (review 1, finding 1)', () => {
  const PAYER = 'ORG-DEH-0001';
  const jwt = (claims: unknown): string =>
    `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
  const viewerOf = (token: string) => {
    const authority = tokenAuthority(token, pinnedTokens(token).organizationId);
    return { roles: authority?.roles ?? null, organizationId: authority?.organizationId ?? null };
  };
  const held = {
    status: 'HELD',
    organizationId: PAYER,
    transactionType: 'PROCUREMENT_ORDER',
    businessLine: null,
    sourceType: null,
    sourceReference: null,
    disputeId: null,
  };

  it('a role removed after the token was minted still counts: the payer’s dispute stays offered', () => {
    // identity-service's rows no longer hold ORGANIZATION_ADMIN; the token, until
    // refreshed, does — and economic-service accepts the dispute on the token.
    const token = jwt({
      org_id: PAYER,
      org_ids: [PAYER],
      org_roles: [`${PAYER}:ORGANIZATION_ADMIN`],
    });
    expect(disputeCommandsFor(held, viewerOf(token))).toEqual(['DISPUTE']);
  });

  it('a role added after the token was minted does not count yet: no resolution form for a 403', () => {
    // The rows now hold UNION_ADMIN; the token does not, so the service refuses.
    const token = jwt({ org_id: PAYER, org_ids: [PAYER], org_roles: [`${PAYER}:FLEET_MANAGER`] });
    expect(
      disputeCommandsFor({ ...held, status: 'DISPUTED', disputeId: 'TXD_A' }, viewerOf(token)),
    ).toEqual([]);
  });
});

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

describe('parsing a command', () => {
  const REASON = 'کالا تحویل نشده و پاسخی هم نیامده است';

  it('builds the dispute body with the reason alone', () => {
    const parsed = parseDisputeCommand(
      disputeFormValues(form({ command: 'DISPUTE', reason: REASON, resolution: 'x'.repeat(20) })),
    );
    expect(parsed).toEqual({ ok: true, request: { command: 'DISPUTE', body: { reason: REASON } } });
  });

  it('builds the resolution body with the resolution alone', () => {
    const parsed = parseDisputeCommand(
      disputeFormValues(form({ command: 'RESOLVE_DISPUTE', resolution: REASON, reason: 'y' })),
    );
    expect(parsed).toEqual({
      ok: true,
      request: { command: 'RESOLVE_DISPUTE', body: { resolution: REASON } },
    });
  });

  it('normalises Arabic letters and whitespace the way every portal text field does', () => {
    const parsed = parseDisputeCommand(
      disputeFormValues(form({ command: 'DISPUTE', reason: '  كالا   تحويل نشده است  ' })),
    );
    expect(parsed).toEqual({
      ok: true,
      request: { command: 'DISPUTE', body: { reason: 'کالا تحویل نشده است' } },
    });
  });

  it.each([
    ['', 'دست‌کم در ۱۰ نویسه'],
    ['کوتاه', 'دست‌کم در ۱۰ نویسه'],
    ['ا'.repeat(1001), 'بیش از ۱۰۰۰ نویسه'],
  ])('refuses a reason of length %#, in Persian digits', (reason, message) => {
    const parsed = parseDisputeCommand(disputeFormValues(form({ command: 'DISPUTE', reason })));
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.fieldErrors.reason).toContain(message);
  });

  it('accepts exactly the limits the service accepts', () => {
    for (const reason of ['ا'.repeat(10), 'ا'.repeat(1000)]) {
      expect(parseDisputeCommand(disputeFormValues(form({ command: 'DISPUTE', reason }))).ok).toBe(
        true,
      );
    }
  });

  it('refuses a command the portal does not know, naming none', () => {
    expect(parseDisputeCommand({ command: 'REFUND', values: EMPTY_DISPUTE_FORM })).toEqual({
      ok: false,
      command: null,
      fieldErrors: {},
    });
  });
});

describe('transaction detail scope', () => {
  const viewer = (organizationId: string, ...roles: string[]) => ({
    ...SESSION,
    organizationId,
    accessToken: actingAccessToken(organizationId, [...roles, 'OPERATOR'], {
      realm_access: { roles: roles.filter((role) => role === 'SYSTEM_ADMIN') },
    }),
  });

  it('hides both parties’ dispute after switching away from a platform membership', async () => {
    const accessToken = actingAccessToken(WIRE.organizationId, [], {
      org_ids: [WIRE.organizationId, 'ORG-TEST-C'],
      org_roles: [`${WIRE.organizationId}:UNION_ADMIN`, 'ORG-TEST-C:ORGANIZATION_ADMIN'],
    });
    const session = { ...SESSION, accessToken, organizationId: 'ORG-TEST-C' };
    const body = { ...WIRE, disputeReason: 'private reason', disputeResolution: 'private outcome' };
    expect(await read(body, 200, session)).toEqual({ kind: 'NOT_FOUND' });
  });

  it.each(['SYSTEM_ADMIN', 'UNION_ADMIN'])(
    'allows %s across parties only for the requested ID',
    async (role) => {
      const session = viewer('ORG-TEST-C', role);
      expect((await read(WIRE, 200, session)).kind).toBe('OK');
      expect(await read({ ...WIRE, id: 'TXN-OTHER' }, 200, session)).toEqual({
        kind: 'MALFORMED',
        correlationId: expect.any(String),
      });
    },
  );

  it('rejects a different transaction even for the same payer', async () => {
    expect(await read({ ...WIRE, id: 'TXN-OTHER' })).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it('allows the payee to read the requested transaction', async () => {
    const session = viewer(WIRE.counterpartyOrganizationId, 'ORGANIZATION_ADMIN');
    expect(await read(WIRE, 200, session)).toMatchObject({ kind: 'OK', data: { id: TXN } });
  });

  it.each([
    { roles: ['OPERATOR'] },
    { roles: ['AUDITOR', 'SYSTEM_ADMIN'] },
    { roles: ['AUDITOR', 'ORGANIZATION_ADMIN'] },
  ])('refuses a reader with roles $roles before fetching', async ({ roles }) => {
    expect(await read(WIRE, 200, viewer(WIRE.organizationId, ...roles))).toEqual({
      kind: 'FORBIDDEN',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed when the session pin has no grant in the token', async () => {
    const session = { ...SESSION, organizationId: 'ORG-TEST-C' };
    expect(await read(WIRE, 200, session)).toEqual({ kind: 'FORBIDDEN' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('issuing a command', () => {
  const platform = {
    ...SESSION,
    ...pinnedTokens(actingAccessToken('ORG_PLATFORM', ['UNION_ADMIN'])),
  };
  const DISPUTE = { command: 'DISPUTE' as const, body: { reason: 'ده نویسهٔ کامل اینجا' } };
  const RESOLVE = {
    command: 'RESOLVE_DISPUTE' as const,
    body: { resolution: 'تحویل تأیید شد و اعتراض برطرف شد', disputeId: 'TXD_A' },
  };

  const opened = { ...WIRE, status: 'DISPUTED', disputeId: 'TXD_A' };
  const resolved = { ...opened, status: 'PENDING_SETTLEMENT', resolvedDisputeId: 'TXD_A' };
  const send = (
    fetchImpl: jest.Mock,
    request: typeof DISPUTE | typeof RESOLVE = DISPUTE,
    session = request.command === 'DISPUTE' ? SESSION : platform,
  ) =>
    issueDisputeCommand(
      session,
      TXN,
      { ...request, partyTag: disputePartyTag(SUBMISSION, WIRE) },
      SUBMISSION,
      fetchImpl as unknown as typeof fetch,
    );

  it('has a path for every command', () => {
    expect(DISPUTE_COMMAND_TABLE).toEqual([
      { command: 'DISPUTE', path: 'dispute' },
      { command: 'RESOLVE_DISPUTE', path: 'resolve-dispute' },
    ]);
  });

  it.each([
    [DISPUTE, 'dispute', 'DISPUTED'],
    [RESOLVE, 'resolve-dispute', 'PENDING_SETTLEMENT'],
    // Escrowed and never authorised: back to HELD, still a done resolution (D-083).
    [RESOLVE, 'resolve-dispute', 'HELD'],
  ])(
    'posts %j to its path with the submission id as the Idempotency-Key',
    async (request, path, target) => {
      const answer = request.command === 'DISPUTE' ? opened : resolved;
      const fetchImpl = jest.fn(async () => jsonResponse(200, { ...answer, status: target }));
      for (const result of [await send(fetchImpl, request), await send(fetchImpl, request)]) {
        expect(result.kind).toBe('CREATED');
        if (result.kind === 'CREATED') expect(result.data).toEqual({ id: TXN, status: target });
      }
      const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe(`http://gateway.test:3000/v1/transactions/${TXN}/${path}`);
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>)['idempotency-key']).toBe(SUBMISSION);
      expect(JSON.parse(init.body as string)).toEqual(request.body);
    },
  );

  it.each(['DISPUTED', 'SETTLED', 'REFUNDED'])(
    'reads a resolution answered %s as unconfirmed: no resolution leaves it there',
    async (status) => {
      const fetchImpl = jest.fn(async () => jsonResponse(200, { ...resolved, status }));
      expect(await send(fetchImpl, RESOLVE)).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
    },
  );

  it('sends the same key again on a retry, so the service replays rather than acting twice', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse(200, opened));
    await send(fetchImpl);
    await send(fetchImpl);
    const keys = fetchImpl.mock.calls.map(
      (args) =>
        (((args as unknown[])[1] as RequestInit).headers as Record<string, string>)[
          'idempotency-key'
        ],
    );
    expect(keys).toEqual([SUBMISSION, SUBMISSION]);
  });

  it('allows the previous resolution to remain on a newly opened dispute', async () => {
    const fetchImpl = jest.fn(async () =>
      jsonResponse(200, { ...opened, resolvedDisputeId: 'TXD_PRIOR' }),
    );
    expect(await send(fetchImpl)).toMatchObject({ kind: 'CREATED' });
  });

  it('cannot confirm a legacy submission without signed parties', async () => {
    const result = await issueDisputeCommand(SESSION, TXN, DISPUTE, SUBMISSION, async () =>
      jsonResponse(200, opened),
    );
    expect(result).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
  });

  it.each([
    ['a disabled type', DISPUTE, { ...opened, transactionType: 'LOGISTICS' }],
    ['an unknown line', DISPUTE, { ...opened, businessLine: 'UNKNOWN' }],
    ['another transaction', DISPUTE, { ...opened, id: 'TXN-OTHER' }],
    ['the wrong state', DISPUTE, { ...opened, status: 'HELD' }],
    ['not a transaction', DISPUTE, { nope: true }],
    ['no dispute', DISPUTE, { ...opened, disputeId: null }],
    ['empty dispute', DISPUTE, { ...opened, disputeId: '' }],
    ['blank dispute', DISPUTE, { ...opened, disputeId: '   ' }],
    ['already decided', DISPUTE, { ...opened, resolvedDisputeId: 'TXD_A' }],
    ['missing decision field', DISPUTE, { ...opened, resolvedDisputeId: undefined }],
    ['other payer', DISPUTE, { ...opened, organizationId: 'ORG-OTHER' }],
    ['other payee', DISPUTE, { ...opened, counterpartyOrganizationId: 'ORG-OTHER' }],
    ['absent payee', DISPUTE, { ...opened, counterpartyOrganizationId: null }],
    ['missing payee field', DISPUTE, { ...opened, counterpartyOrganizationId: undefined }],
    ['platform, other payer', RESOLVE, { ...resolved, organizationId: 'ORG-OTHER' }],
    ['platform, other payee', RESOLVE, { ...resolved, counterpartyOrganizationId: 'ORG-OTHER' }],
    ['other dispute', RESOLVE, { ...resolved, disputeId: 'TXD_B' }],
    ['other decision', RESOLVE, { ...resolved, resolvedDisputeId: 'TXD_B' }],
    ['unattributed decision', RESOLVE, { ...resolved, resolvedDisputeId: null }],
    [
      'matching ids for another dispute',
      RESOLVE,
      { ...resolved, disputeId: 'TXD_B', resolvedDisputeId: 'TXD_B' },
    ],
  ] as const)('leaves fresh and replayed 200s unconfirmed for %s', async (_name, request, body) => {
    const fetchImpl = jest.fn<Promise<Response>, [unknown, RequestInit]>(async () =>
      jsonResponse(200, body),
    );
    for (const result of [await send(fetchImpl, request), await send(fetchImpl, request)]) {
      expect(result).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
    }
    expect(
      fetchImpl.mock.calls.map(([, init]) => new Headers(init?.headers).get('idempotency-key')),
    ).toEqual([SUBMISSION, SUBMISSION]);
  });

  it.each([
    ['payee', DISPUTE, WIRE.counterpartyOrganizationId, ['ORGANIZATION_ADMIN']],
    ['payer resolving', RESOLVE, WIRE.organizationId, ['ORGANIZATION_ADMIN']],
    ['auditor', RESOLVE, WIRE.organizationId, ['SYSTEM_ADMIN', 'AUDITOR']],
  ] as const)('cannot confirm a matching answer for a %s', async (_name, request, org, roles) => {
    const session = { ...SESSION, ...pinnedTokens(actingAccessToken(org, [...roles])) };
    const fetchImpl = jest.fn(async () =>
      jsonResponse(200, request.command === 'DISPUTE' ? opened : resolved),
    );
    expect(await send(fetchImpl, request, session)).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
  });

  it('says a state that moved meanwhile in fixed Persian, never the service’s sentence', async () => {
    const result = await send(
      jest.fn(async () =>
        problem(409, 'INVALID_STATE_TRANSITION', 'A DISPUTED transaction cannot be disputed'),
      ),
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      message: DISPUTE_FIELD_MAPPING.byCode?.INVALID_STATE_TRANSITION,
    });
    expect(JSON.stringify(result)).not.toMatch(/DISPUTED|cannot/);
  });

  it('puts a validation problem on the field, in fixed Persian', async () => {
    const result = await send(
      jest.fn(async () =>
        problem(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: 'reason', code: 'too_small', message: 'String must contain at least 10' },
        ]),
      ),
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      fieldErrors: { reason: DISPUTE_FIELD_MAPPING.byCode?.VALIDATION_FAILED },
    });
    expect(JSON.stringify(result)).not.toContain('String must');
  });

  it('never echoes service text for a code it has no sentence for (a bidi control)', async () => {
    const result = await send(
      jest.fn(async () =>
        problem(422, 'BUSINESS_RULE_VIOLATION', 'raw ‮ text', [
          { path: 'elsewhere', message: 'bad ‮ x' },
        ]),
      ),
    );
    expect(result.kind).toBe('INVALID');
    const rendered = JSON.stringify(result, (key, value: unknown) =>
      key === 'correlationId' ? undefined : value,
    );
    expect(rendered).not.toMatch(/‮|raw|bad/i);
    expect(rendered).toContain(DISPUTE_FIELD_MAPPING.fallback);
  });

  it.each(['IDEMPOTENCY_KEY_REUSED', 'OPTIMISTIC_LOCK_FAILED', 'CONFLICT'])(
    'says %s in fixed Persian',
    async (code) => {
      const result = await send(jest.fn(async () => problem(409, code, 'English')));
      expect(result).toMatchObject({
        kind: 'INVALID',
        message: DISPUTE_FIELD_MAPPING.byCode?.[code],
      });
    },
  );

  it('reads a 409 with Retry-After as still in progress', async () => {
    const result = await send(
      jest.fn(async () =>
        jsonResponse(
          409,
          { code: 'CONFLICT', message: 'in flight', correlationId: 'corr-1' },
          { 'retry-after': '1' },
        ),
      ),
    );
    expect(result).toMatchObject({ kind: 'IN_PROGRESS' });
  });

  it.each([
    [403, 'TENANT_MISMATCH', 'FORBIDDEN'],
    [403, 'INSUFFICIENT_ROLE', 'FORBIDDEN'],
    [404, 'NOT_FOUND', 'NOT_FOUND'],
  ])('reads %i %s as %s', async (status, code, kind) => {
    expect(await send(jest.fn(async () => problem(status, code, 'x')))).toMatchObject({ kind });
  });

  it.each([500, 502, 503, 504])(
    'reads a %i as unconfirmed — the command may have committed before it',
    async (status) => {
      expect(
        await send(jest.fn(async () => problem(status, 'INTERNAL_ERROR', 'down'))),
      ).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
    },
  );

  it('reads a failure with no problem body, or a dropped connection, as unconfirmed', async () => {
    expect(await send(jest.fn(async () => new Response('<html>', { status: 502 })))).toMatchObject({
      kind: 'UNKNOWN_OUTCOME',
    });
    expect(
      await send(
        jest.fn(async () => {
          throw new TypeError('fetch failed');
        }),
      ),
    ).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
  });
});
