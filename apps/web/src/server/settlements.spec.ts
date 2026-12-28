/**
 * @jest-environment node
 */
import { MAX_AMOUNT_MINOR } from '@rasta/contracts';

import { invalidAmounts } from '@/test/finance-amounts';
import {
  fetchReturnReversal,
  fetchSettlement,
  fetchSettlements,
  SETTLEMENTS_PER_PAGE,
} from './settlements';
import type { WebSession } from './session';
import {
  NoActingOrganization,
  tenantCredential,
  UnresolvedSessionOrganization,
} from './session-organization';
import { actingAccessToken } from '@/test/session-token';

jest.mock('./session-organization', () => {
  const actual =
    jest.requireActual<typeof import('./session-organization')>('./session-organization');
  return { ...actual, tenantCredential: jest.fn(actual.tenantCredential) };
});

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN']);

/**
 * Reading settlements. The cases that would be silent if wrong: an amount
 * coerced to a `number`, a "next page" offered when there is none (or not
 * offered when there is), the payer/payee side sent as the wrong flag, and a
 * non-party's 404 turned into something other than "absent".
 */

const SESSION: WebSession = {
  subject: 'USR_1',
  username: 'admin',
  organizationId: 'ORG-A',
  accessToken: ACCESS_TOKEN_VALUE,
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
};

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
  });
});

function answering(body: unknown, status = 200) {
  const urls: string[] = [];
  const impl = (async (url: RequestInfo | URL) => {
    urls.push(String(url));
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { impl, urls };
}

function withFetch<T>(handler: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

const MAX = MAX_AMOUNT_MINOR.toString();
const OVERFLOW = (MAX_AMOUNT_MINOR + 1n).toString();
const MAX_LESS_ONE = (MAX_AMOUNT_MINOR - 1n).toString();

const settlementId = (n: number): string => `STL_${String(n).padStart(26, '0')}`;

const row = (n: number, overrides: Record<string, unknown> = {}) => ({
  id: settlementId(n),
  transactionId: 'TXN-1',
  journalId: 'JRN-1',
  payerOrganizationId: 'ORG-A',
  payeeOrganizationId: 'ORG-B',
  grossAmountMinor: MAX,
  commissionAmountMinor: '1',
  netAmountMinor: MAX_LESS_ONE,
  currency: 'IRR',
  settledAt: '2026-09-20T08:00:00.000Z',
  settledBy: 'USR_9',
  ...overrides,
});

describe('settlement reads', () => {
  it.each([
    ['operator', actingAccessToken('ORG-A', ['OPERATOR'])],
    [
      'administrator elsewhere',
      actingAccessToken('ORG-B', ['ORGANIZATION_ADMIN'], {
        org_ids: ['ORG-A', 'ORG-B'],
        org_roles: ['ORG-A:OPERATOR', 'ORG-B:ORGANIZATION_ADMIN'],
      }),
    ],
    [
      'auditor',
      actingAccessToken('ORG-A', ['AUDITOR', 'ORGANIZATION_ADMIN'], {
        realm_access: { roles: ['SYSTEM_ADMIN'] },
      }),
    ],
  ])('refuses an %s before minting a settlement credential', async (_, accessToken) => {
    const session = { ...SESSION, accessToken };
    const { impl, urls } = answering({});
    await withFetch(impl, async () => {
      expect(await fetchSettlement(session, settlementId(1))).toEqual({ kind: 'FORBIDDEN' });
      expect(await fetchSettlements(session, { view: 'PAID' })).toEqual({ kind: 'FORBIDDEN' });
      expect(await fetchSettlements(session, { view: 'RECEIVED' })).toEqual({ kind: 'FORBIDDEN' });
      expect(await fetchReturnReversal(session, settlementId(1), 'RET_' + 'B'.repeat(26))).toEqual({
        kind: 'FORBIDDEN',
      });
    });
    expect(urls).toEqual([]);
    expect(tenantCredential).not.toHaveBeenCalled();
  });

  it.each([
    {
      session: { ...SESSION, organizationId: 'ORG-B' },
      error: UnresolvedSessionOrganization,
    },
    {
      session: { ...SESSION, organizationId: null, accessToken: actingAccessToken(null) },
      error: NoActingOrganization,
    },
  ])('refuses an unresolved or absent settlement pin %#', async ({ session, error }) => {
    const { impl, urls } = answering({});
    await withFetch(impl, async () => {
      await expect(fetchSettlement(session, settlementId(1))).rejects.toThrow(error);
      await expect(fetchSettlements(session, { view: 'PAID' })).rejects.toThrow(error);
    });
    expect(tenantCredential).not.toHaveBeenCalled();
    expect(urls).toEqual([]);
  });

  it.each([
    ['identical parties', { payeeOrganizationId: 'ORG-A' }],
    ['invalid counterparty', { payeeOrganizationId: ' ' }],
    ['invalid transaction', { transactionId: 'TXN_?' }],
    ['invalid journal', { journalId: '../private' }],
    ['wrong currency', { currency: 'USD' }],
    ['local timestamp', { settledAt: '2026-09-20T08:00:00' }],
    ['invalid UTC date', { settledAt: '2026-02-30T08:00:00Z' }],
    ['non-UTC timestamp', { settledAt: '2026-09-20T08:00:00+03:30' }],
    ['unexpected reversal', { reversal: { grossAmountMinor: '1' } }],
    ['reversal status', { status: 'REVERSED' }],
  ] as const)('rejects %s on both reads without exposing data', async (_, fields) => {
    const item = row(1, fields);
    const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };
    expect(await withFetch(answering(item).impl, () => fetchSettlement(SESSION, item.id))).toEqual(
      malformed,
    );
    expect(
      await withFetch(answering({ items: [item] }).impl, () =>
        fetchSettlements(SESSION, { view: 'PAID' }),
      ),
    ).toEqual(malformed);
  });

  it.each([
    ['1', '0', '1'],
    [MAX, '0', MAX],
    [MAX, MAX, '0'],
    [MAX, '1', MAX_LESS_ONE],
  ])('preserves %s minus %s = %s as strings on both reads', async (gross, commission, net) => {
    const amounts = {
      grossAmountMinor: gross,
      commissionAmountMinor: commission,
      netAmountMinor: net,
    };
    const item = row(1, amounts);
    const detail = await withFetch(answering(item).impl, () => fetchSettlement(SESSION, item.id));
    const page = await withFetch(answering({ items: [item] }).impl, () =>
      fetchSettlements(SESSION, { view: 'PAID' }),
    );
    expect(detail).toMatchObject({ kind: 'OK', data: amounts });
    expect(detail).not.toHaveProperty('data.settledBy');
    expect(page).toMatchObject({ kind: 'OK', data: { items: [amounts], nextCursor: null } });
  });

  describe.each([
    ['zero gross', '0', '0', '0'],
    ['negative gross', '-1', '0', '1'],
    ['negative commission', '1', '-1', '2'],
    ['negative net', '1', '2', '-1'],
    ['unbounded digits', '9'.repeat(10_000), '0', '1'],
    ['gross overflow', OVERFLOW, '1', MAX],
    ['commission overflow', MAX, OVERFLOW, '0'],
    ['net overflow', MAX, '0', OVERFLOW],
    ['one unit too high above safe integer precision', MAX, '1', MAX],
    ['one unit too low', '2', '0', '1'],
    ['fractional net', '1', '0', '1.5'],
    ['padded commission', '1', '00', '1'],
    ['non-string gross', 1, '0', '1'],
  ])('%s', (_reason, grossAmountMinor, commissionAmountMinor, netAmountMinor) => {
    const invalid = row(2, { grossAmountMinor, commissionAmountMinor, netAmountMinor });
    const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };

    it('rejects the detail', async () => {
      const { impl } = answering(invalid);
      expect(await withFetch(impl, () => fetchSettlement(SESSION, invalid.id))).toEqual(malformed);
    });

    it('rejects the entire page', async () => {
      const { impl } = answering({ items: [row(1), invalid] });
      expect(await withFetch(impl, () => fetchSettlements(SESSION, { view: 'PAID' }))).toEqual(
        malformed,
      );
    });
  });
});

describe('fetchSettlements', () => {
  it('asks for the payer view with incoming=false and the payee view with incoming=true', async () => {
    const paid = answering({ items: [] });
    await withFetch(paid.impl, () => fetchSettlements(SESSION, { view: 'PAID' }));
    expect(new URL(paid.urls[0]!).searchParams.get('incoming')).toBe('false');

    const received = answering({ items: [] });
    await withFetch(received.impl, () => fetchSettlements(SESSION, { view: 'RECEIVED' }));
    expect(new URL(received.urls[0]!).searchParams.get('incoming')).toBe('true');
  });

  describe.each(['PAID', 'RECEIVED'] as const)('%s', (view) => {
    const incoming = { payerOrganizationId: 'ORG-B', payeeOrganizationId: 'ORG-A' };
    const matching = view === 'PAID' ? {} : incoming;
    const opposite = view === 'PAID' ? incoming : {};

    it('allows the matching party', async () => {
      const { impl } = answering({ items: [row(1, { ...matching, settledBy: undefined })] });
      const result = await withFetch(impl, () => fetchSettlements(SESSION, { view }));
      expect(result).toMatchObject({ kind: 'OK', data: { items: [{ id: settlementId(1) }] } });
    });

    it.each([
      ['foreign', { payerOrganizationId: 'ORG-C' }],
      ['opposite side', opposite],
    ] as const)('rejects a %s row even in the lookahead', async (_, invalid) => {
      for (const index of [0, SETTLEMENTS_PER_PAGE]) {
        const items = Array.from({ length: index + 1 }, (_, i) =>
          row(i, i === index ? invalid : matching),
        );
        const { impl } = answering({ items });
        const result = await withFetch(impl, () => fetchSettlements(SESSION, { view }));
        expect(result).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
      }
    });
  });

  it('does not carry the user who settled', async () => {
    const { impl } = answering({ items: [row(1)] });
    const result = await withFetch(impl, () => fetchSettlements(SESSION, { view: 'PAID' }));
    expect(result.kind).toBe('OK');
    expect(JSON.stringify(result)).not.toContain('USR_9');
  });

  it('asks for one row more than it shows, and uses the last shown row as the cursor', async () => {
    const rows = Array.from({ length: SETTLEMENTS_PER_PAGE + 1 }, (_, i) => row(i));
    const { impl, urls } = answering({ items: rows });
    const result = await withFetch(impl, () =>
      fetchSettlements(SESSION, { view: 'PAID', cursor: settlementId(99) }),
    );

    const params = new URL(urls[0]!).searchParams;
    expect(params.get('limit')).toBe(String(SETTLEMENTS_PER_PAGE + 1));
    expect(params.get('cursor')).toBe(settlementId(99));
    if (result.kind !== 'OK') throw new Error('expected OK');
    expect(result.data.items).toHaveLength(SETTLEMENTS_PER_PAGE);
    expect(result.data.nextCursor).toBe(settlementId(SETTLEMENTS_PER_PAGE - 1));
  });

  it('offers no next page when exactly a page came back', async () => {
    const rows = Array.from({ length: SETTLEMENTS_PER_PAGE }, (_, i) => row(i));
    const { impl } = answering({ items: rows });
    const result = await withFetch(impl, () => fetchSettlements(SESSION, { view: 'PAID' }));
    if (result.kind !== 'OK') throw new Error('expected OK');
    expect(result.data.nextCursor).toBeNull();
  });

  it('rejects the entire page when only the lookahead row is inconsistent', async () => {
    const items = Array.from({ length: SETTLEMENTS_PER_PAGE }, (_, i) => row(i));
    items.push(row(SETTLEMENTS_PER_PAGE, { netAmountMinor: MAX }));
    const { impl } = answering({ items });
    const result = await withFetch(impl, () => fetchSettlements(SESSION, { view: 'PAID' }));
    expect(result).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
  });

  it('refuses an invalid settlement ID before it can become a cursor', async () => {
    const items = Array.from({ length: SETTLEMENTS_PER_PAGE + 1 }, (_, i) =>
      row(i, i === SETTLEMENTS_PER_PAGE - 1 ? { id: '../private' } : {}),
    );
    const { impl } = answering({ items });
    expect(await withFetch(impl, () => fetchSettlements(SESSION, { view: 'PAID' }))).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it.each([
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [503, 'UNAVAILABLE'],
  ])('maps a %i to %s', async (status, kind) => {
    const { impl } = answering({ code: 'X', message: 'x' }, status);
    const result = await withFetch(impl, () => fetchSettlements(SESSION, { view: 'PAID' }));
    expect(result.kind).toBe(kind);
  });
});

describe('fetchSettlement', () => {
  it('withholds detail belonging only to the token’s active organization after a switch', async () => {
    const { impl } = answering(row(1, { payerOrganizationId: 'ORG-C' }));
    const result = await withFetch(impl, () => fetchSettlement(refreshed, settlementId(1)));
    expect(tenantCredential).toHaveBeenCalledWith(refreshed);
    expect(result).toStrictEqual(malformed);
  });

  it('reads the requested detail for either party', async () => {
    for (const organizationId of ['ORG-A', 'ORG-B']) {
      const session = {
        ...SESSION,
        organizationId,
        accessToken: actingAccessToken(organizationId, ['UNION_ADMIN']),
      };
      const { impl, urls } = answering(row(1));
      const result = await withFetch(impl, () => fetchSettlement(session, settlementId(1)));
      expect(urls[0]).toContain('/v1/settlements/' + settlementId(1));
      expect(result).toMatchObject({ kind: 'OK', data: { id: settlementId(1) } });
    }
  });

  it.each([
    ['wrong ID', row(2)],
    ['foreign party', row(1, { payerOrganizationId: 'ORG-C' })],
    ['foreign party and wrong ID', row(2, { payerOrganizationId: 'ORG-C' })],
  ])('rejects %s even for an administrator with another membership', async (_, item) => {
    const session = {
      ...SESSION,
      accessToken: actingAccessToken('ORG-A', ['UNION_ADMIN'], {
        realm_access: { roles: ['SYSTEM_ADMIN'] },
        org_ids: ['ORG-A', 'ORG-C'],
        org_roles: ['ORG-A:UNION_ADMIN', 'ORG-C:ORGANIZATION_ADMIN'],
      }),
    };
    const { impl, urls } = answering(item);
    const result = await withFetch(impl, () => fetchSettlement(session, settlementId(1)));
    expect(urls).toHaveLength(1);
    expect(result).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
  });

  it.each(['..', 'a/b', ' ', 'STL_invalid'])('refuses invalid path ID %s locally', async (id) => {
    const { impl, urls } = answering(row(1));
    expect(await withFetch(impl, () => fetchSettlement(SESSION, id))).toEqual({
      kind: 'NOT_FOUND',
    });
    expect(urls).toEqual([]);
  });

  it("answers a non-party's settlement exactly as a missing one", async () => {
    const body = { code: 'NOT_FOUND', message: 'Settlement was not found' };
    const theirs = await withFetch(answering(body, 404).impl, () =>
      fetchSettlement(SESSION, settlementId(9)),
    );
    const missing = await withFetch(answering(body, 404).impl, () =>
      fetchSettlement(SESSION, settlementId(10)),
    );
    expect(theirs).toEqual(missing);
    expect(theirs).toEqual({ kind: 'NOT_FOUND' });
  });
});

// A refreshed token can have B active while this session is still pinned to A.
const refreshed: WebSession = {
  ...SESSION,
  accessToken: actingAccessToken('ORG-B', [], {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:ORGANIZATION_ADMIN', 'ORG-B:ORGANIZATION_ADMIN'],
  }),
};
const switched: WebSession = { ...refreshed, organizationId: 'ORG-B' };
const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };
const foreign = { payerOrganizationId: 'ORG-C', payeeOrganizationId: 'ORG-D' };
const reversed = { payerOrganizationId: 'ORG-B', payeeOrganizationId: 'ORG-A' };

describe.each(['private-test-value', '2026-09-20', '2026-09-20T08:00:00'])(
  'invalid settlement instant %#',
  (settledAt) => {
    it('rejects the detail without disclosing the value', async () => {
      const { impl } = answering(row(1, { settledAt }));
      const result = await withFetch(impl, () => fetchSettlement(SESSION, settlementId(1)));
      expect(JSON.stringify(result).includes(settledAt)).toBe(false);
      expect(result).toStrictEqual(malformed);
    });

    it.each([
      { position: 'visible', index: 0 },
      { position: 'lookahead', index: SETTLEMENTS_PER_PAGE },
    ])('rejects both views without disclosing the $position value', async ({ index }) => {
      const items = Array.from({ length: index + 1 }, (_, i) =>
        row(i, i === index ? { settledAt } : {}),
      );
      await withFetch(answering({ items }).impl, async () => {
        const paid = await fetchSettlements(refreshed, { view: 'PAID' });
        const received = await fetchSettlements(switched, { view: 'RECEIVED' });
        for (const result of [paid, received]) {
          expect(JSON.stringify(result).includes(settledAt)).toBe(false);
          expect(result).toStrictEqual(malformed);
        }
      });
    });
  },
);

describe('settlement amounts', () => {
  const validSplits = [
    { grossAmountMinor: '100', commissionAmountMinor: '10', netAmountMinor: '90' },
    { grossAmountMinor: MAX, commissionAmountMinor: '0', netAmountMinor: MAX },
    { grossAmountMinor: MAX, commissionAmountMinor: MAX, netAmountMinor: '0' },
  ];
  const invalidSplits = [
    { grossAmountMinor: '100', commissionAmountMinor: '10', netAmountMinor: '900' },
    { grossAmountMinor: '100', commissionAmountMinor: '10', netAmountMinor: '-3' },
    // Balances algebraically, but commission cannot exceed gross.
    { grossAmountMinor: '100', commissionAmountMinor: '103', netAmountMinor: '-3' },
    // A one-rial shortfall that would disappear with Number arithmetic.
    {
      grossAmountMinor: MAX,
      commissionAmountMinor: '1',
      netAmountMinor: '9223372036854775805',
    },
  ];
  const invalidMoney = [...invalidAmounts, ...invalidSplits];

  it.each(validSplits)('preserves exact strings in detail and list %#', async (amounts) => {
    const item = row(1, amounts);
    const detail = await withFetch(answering(item).impl, () => fetchSettlement(SESSION, item.id));
    const page = await withFetch(answering({ items: [item] }).impl, () =>
      fetchSettlements(SESSION, { view: 'PAID' }),
    );
    expect(detail).toMatchObject({ kind: 'OK', data: amounts });
    expect(page).toMatchObject({ kind: 'OK', data: { items: [amounts], nextCursor: null } });
  });

  it.each(invalidMoney)('rejects the entire detail for invalid money %#', async (amounts) => {
    const { impl } = answering(row(1, amounts));
    expect(await withFetch(impl, () => fetchSettlement(SESSION, settlementId(1)))).toStrictEqual(
      malformed,
    );
  });

  describe.each([
    { position: 'visible', index: 1 },
    { position: 'lookahead', index: SETTLEMENTS_PER_PAGE },
  ])('invalid money in a $position row', ({ index }) => {
    it.each(invalidMoney)('rejects both page directions %#', async (amounts) => {
      const items = Array.from({ length: index }, (_, i) => row(i));
      items.push(row(index, amounts));
      await withFetch(answering({ items }).impl, async () => {
        expect(await fetchSettlements(refreshed, { view: 'PAID' })).toStrictEqual(malformed);
        expect(await fetchSettlements(switched, { view: 'RECEIVED' })).toStrictEqual(malformed);
      });
    });
  });
});

describe('fetchSettlements', () => {
  it.each([
    { view: 'PAID', session: refreshed, invalid: foreign },
    { view: 'RECEIVED', session: switched, invalid: foreign },
    { view: 'PAID', session: refreshed, invalid: reversed },
    { view: 'RECEIVED', session: switched, invalid: reversed },
  ] as const)(
    'rejects the entire $view page when the extra row has payer $invalid.payerOrganizationId',
    async ({ view, session, invalid }) => {
      const items = Array.from({ length: SETTLEMENTS_PER_PAGE }, (_, i) => row(i));
      items.push(row(SETTLEMENTS_PER_PAGE, invalid));
      const { impl } = answering({ items });
      const result = await withFetch(impl, () =>
        fetchSettlements(session, { view, cursor: settlementId(99) }),
      );
      expect(result).toStrictEqual(malformed);
    },
  );

  it('checks both directions against the session pin after an organization switch', async () => {
    const { impl } = answering({ items: [row(1)] });
    await withFetch(impl, async () => {
      expect((await fetchSettlements(refreshed, { view: 'PAID' })).kind).toBe('OK');
      expect(await fetchSettlements(refreshed, { view: 'RECEIVED' })).toStrictEqual(malformed);
      expect(await fetchSettlements(switched, { view: 'PAID' })).toStrictEqual(malformed);
      expect((await fetchSettlements(switched, { view: 'RECEIVED' })).kind).toBe('OK');
    });
  });
});

describe('fetchReturnReversal', () => {
  const settlementId = 'STL_' + 'A'.repeat(26);
  const returnRequestId = 'RET_' + 'B'.repeat(26);
  const reversalId = 'SRV_' + 'C'.repeat(26);
  const reversal = {
    settlementId,
    returnRequestId,
    transactionId: 'TX_1',
    orderId: 'ORD_1',
    payerOrganizationId: 'ORG-A',
    payeeOrganizationId: 'ORG-B',
    currency: 'IRR',
    simulated: true,
    grossAmountMinor: MAX,
    outcome: { status: 'APPLIED', grossMinor: MAX, reversalId },
  };

  it('rejects a reversal payable by the active token organization after switching away', async () => {
    const result = await withFetch(answering({ ...reversal, ...reversed }).impl, () =>
      fetchReturnReversal(refreshed, settlementId, returnRequestId),
    );
    expect(result).toStrictEqual(malformed);
  });

  it('accepts the largest storable reversal', async () => {
    const result = await withFetch(answering(reversal).impl, () =>
      fetchReturnReversal(SESSION, settlementId, returnRequestId),
    );
    expect(result).toStrictEqual({ kind: 'OK', data: reversal });
  });

  it.each([
    { grossAmountMinor: OVERFLOW },
    { outcome: { status: 'APPLIED', grossMinor: OVERFLOW } },
    { outcome: { ...reversal.outcome, reversalId: null } },
    { outcome: { ...reversal.outcome, reversalId: returnRequestId } },
    { outcome: { ...reversal.outcome, reversalId: 'SRV_' + 'I'.repeat(26) } },
    { outcome: { ...reversal.outcome, reversalId: reversalId + '?lookup=1' } },
    { outcome: { status: 'UNLINKED', reversalId } },
    { outcome: { status: 'PENDING', reversalId } },
    { outcome: { status: 'REJECTED', reversalId } },
    { settlementId: 'STL_' + 'C'.repeat(26) },
    { returnRequestId: 'RET_' + 'C'.repeat(26) },
    { payerOrganizationId: 'ORG-C' },
    { grossAmountMinor: '1' },
  ])('rejects mismatched, malformed or overflowing reversals %#', async (invalid) => {
    const result = await withFetch(answering({ ...reversal, ...invalid }).impl, () =>
      fetchReturnReversal(SESSION, settlementId, returnRequestId),
    );
    expect(result).toStrictEqual(malformed);
  });
});
