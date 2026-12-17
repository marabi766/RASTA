/**
 * @jest-environment node
 */
import {
  fetchReturnReversal,
  fetchSettlement,
  fetchSettlements,
  SETTLEMENTS_PER_PAGE,
} from './settlements';
import { invalidAmounts, MAX_MINOR, OVERFLOW_MINOR } from '@/test/finance-amounts';
import type { WebSession } from './session';
import { actingAccessToken } from '@/test/session-token';

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG_A');

/**
 * Reading settlements. The cases that would be silent if wrong: an amount
 * coerced to a `number`, a "next page" offered when there is none (or not
 * offered when there is), the payer/payee side sent as the wrong flag, and a
 * non-party's 404 turned into something other than "absent".
 */

const SESSION: WebSession = {
  subject: 'USR_1',
  username: 'admin',
  organizationId: 'ORG_A',
  accessToken: ACCESS_TOKEN_VALUE,
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
};

// A refreshed token can have B active while this session is still pinned to A.
const refreshed: WebSession = {
  ...SESSION,
  accessToken: actingAccessToken('ORG_B', [], {
    org_ids: ['ORG_A', 'ORG_B'],
    org_roles: ['ORG_A:ORGANIZATION_ADMIN', 'ORG_B:ORGANIZATION_ADMIN'],
  }),
};
const switched: WebSession = { ...refreshed, organizationId: 'ORG_B' };
const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };
const foreign = { payerOrganizationId: 'ORG_C', payeeOrganizationId: 'ORG_D' };
const reversed = { payerOrganizationId: 'ORG_B', payeeOrganizationId: 'ORG_A' };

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

const row = (n: number, overrides: Record<string, unknown> = {}) => ({
  id: `SET_${n}`,
  transactionId: 'TX_1',
  journalId: 'JRN_1',
  payerOrganizationId: 'ORG_A',
  payeeOrganizationId: 'ORG_B',
  grossAmountMinor: MAX_MINOR,
  commissionAmountMinor: '100',
  netAmountMinor: '9223372036854775707',
  currency: 'IRR',
  settledAt: '2026-09-20T08:00:00.000Z',
  settledBy: 'USR_9',
  ...overrides,
});

describe.each(['private-test-value', '2026-09-20', '2026-09-20T08:00:00'])(
  'invalid settlement instant %#',
  (settledAt) => {
    it('rejects the detail without disclosing the value', async () => {
      const { impl } = answering(row(1, { settledAt }));
      const result = await withFetch(impl, () => fetchSettlement(SESSION, 'SET_1'));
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
    { grossAmountMinor: MAX_MINOR, commissionAmountMinor: '0', netAmountMinor: MAX_MINOR },
    { grossAmountMinor: MAX_MINOR, commissionAmountMinor: MAX_MINOR, netAmountMinor: '0' },
  ];
  const invalidSplits = [
    { grossAmountMinor: '100', commissionAmountMinor: '10', netAmountMinor: '900' },
    { grossAmountMinor: '100', commissionAmountMinor: '10', netAmountMinor: '-3' },
    // Balances algebraically, but commission cannot exceed gross.
    { grossAmountMinor: '100', commissionAmountMinor: '103', netAmountMinor: '-3' },
    // A one-rial shortfall that would disappear with Number arithmetic.
    {
      grossAmountMinor: MAX_MINOR,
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
    expect(await withFetch(impl, () => fetchSettlement(SESSION, 'SET_1'))).toStrictEqual(malformed);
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
        fetchSettlements(session, { view, cursor: 'SET_PREV' }),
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

  it('asks for the payer view with incoming=false and the payee view with incoming=true', async () => {
    const paid = answering({ items: [] });
    await withFetch(paid.impl, () => fetchSettlements(SESSION, { view: 'PAID' }));
    expect(new URL(paid.urls[0]!).searchParams.get('incoming')).toBe('false');

    const received = answering({ items: [] });
    await withFetch(received.impl, () => fetchSettlements(SESSION, { view: 'RECEIVED' }));
    expect(new URL(received.urls[0]!).searchParams.get('incoming')).toBe('true');
  });

  it('does not carry the user who settled', async () => {
    const { impl } = answering({ items: [row(1)] });
    const result = await withFetch(impl, () => fetchSettlements(SESSION, { view: 'PAID' }));
    expect(JSON.stringify(result)).not.toContain('USR_9');
  });

  it('asks for one row more than it shows, and uses the last shown row as the cursor', async () => {
    const rows = Array.from({ length: SETTLEMENTS_PER_PAGE + 1 }, (_, i) => row(i));
    const { impl, urls } = answering({ items: rows });
    const result = await withFetch(impl, () =>
      fetchSettlements(SESSION, { view: 'PAID', cursor: 'SET_PREV' }),
    );

    const params = new URL(urls[0]!).searchParams;
    expect(params.get('limit')).toBe(String(SETTLEMENTS_PER_PAGE + 1));
    expect(params.get('cursor')).toBe('SET_PREV');
    if (result.kind !== 'OK') throw new Error('expected OK');
    expect(result.data.items).toHaveLength(SETTLEMENTS_PER_PAGE);
    expect(result.data.nextCursor).toBe(`SET_${SETTLEMENTS_PER_PAGE - 1}`);
  });

  it('offers no next page when exactly a page came back', async () => {
    const rows = Array.from({ length: SETTLEMENTS_PER_PAGE }, (_, i) => row(i));
    const { impl } = answering({ items: rows });
    const result = await withFetch(impl, () => fetchSettlements(SESSION, { view: 'PAID' }));
    if (result.kind !== 'OK') throw new Error('expected OK');
    expect(result.data.nextCursor).toBeNull();
  });

  it('refuses a fractional amount as MALFORMED', async () => {
    const { impl } = answering({ items: [row(1, { netAmountMinor: '12.5' })] });
    const result = await withFetch(impl, () => fetchSettlements(SESSION, { view: 'PAID' }));
    expect(result.kind).toBe('MALFORMED');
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

describe('fetchReturnReversal', () => {
  const settlementId = 'STL_' + 'A'.repeat(26);
  const returnRequestId = 'RET_' + 'B'.repeat(26);
  const reversal = {
    settlementId,
    returnRequestId,
    transactionId: 'TX_1',
    orderId: 'ORD_1',
    payerOrganizationId: 'ORG_A',
    payeeOrganizationId: 'ORG_B',
    currency: 'IRR',
    simulated: true,
    grossAmountMinor: MAX_MINOR,
    outcome: { status: 'APPLIED', grossMinor: MAX_MINOR },
  };

  it('accepts the largest storable reversal', async () => {
    const result = await withFetch(answering(reversal).impl, () =>
      fetchReturnReversal(SESSION, settlementId, returnRequestId),
    );
    expect(result).toStrictEqual({ kind: 'OK', data: reversal });
  });

  it.each([
    { grossAmountMinor: OVERFLOW_MINOR },
    { outcome: { status: 'APPLIED', grossMinor: OVERFLOW_MINOR } },
  ])('rejects overflowing reversal amounts %#', async (invalid) => {
    const result = await withFetch(answering({ ...reversal, ...invalid }).impl, () =>
      fetchReturnReversal(SESSION, settlementId, returnRequestId),
    );
    expect(result).toStrictEqual(malformed);
  });
});

describe('fetchSettlement', () => {
  it('reads one by id, escaping it', async () => {
    const { impl, urls } = answering(row(1, { id: 'a/b' }));
    const result = await withFetch(impl, () => fetchSettlement(SESSION, 'a/b'));
    expect(urls[0]).toContain('/v1/settlements/a%2Fb');
    expect(result.kind).toBe('OK');
  });

  it('refuses another settlement even with the same parties', async () => {
    const { impl } = answering(row(2));
    expect(await withFetch(impl, () => fetchSettlement(SESSION, 'SET_1'))).toStrictEqual(malformed);
  });

  it('refuses an unrelated settlement even with the requested id', async () => {
    const { impl } = answering(row(1, foreign));
    expect(await withFetch(impl, () => fetchSettlement(SESSION, 'SET_1'))).toStrictEqual(malformed);
  });

  it('accepts the payee only when its organization is pinned', async () => {
    const { impl } = answering(row(1, { payerOrganizationId: 'ORG_C' }));
    await withFetch(impl, async () => {
      expect(await fetchSettlement(refreshed, 'SET_1')).toStrictEqual(malformed);
      expect((await fetchSettlement(switched, 'SET_1')).kind).toBe('OK');
    });
  });

  it("answers a non-party's settlement exactly as a missing one", async () => {
    const body = { code: 'NOT_FOUND', message: 'Settlement was not found' };
    const theirs = await withFetch(answering(body, 404).impl, () =>
      fetchSettlement(SESSION, 'SET_9'),
    );
    const missing = await withFetch(answering(body, 404).impl, () =>
      fetchSettlement(SESSION, 'SET_X'),
    );
    expect(theirs).toEqual(missing);
    expect(theirs).toEqual({ kind: 'NOT_FOUND' });
  });
});
