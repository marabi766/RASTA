/**
 * @jest-environment node
 */
import {
  fetchHolds,
  fetchPaymentProvider,
  fetchTransactions,
  fetchWallet,
  parseTopUpForm,
  topUpFormValues,
  TOP_UP_FIELD_MAPPING,
} from './wallet';
import { EMPTY_TOP_UP_FORM } from '@/lib/wallet-fields';
import type { WebSession } from './session';
import { actingAccessToken } from '@/test/session-token';
import WalletPage from '@/app/wallet/page';
import { currentSession } from './current-session';
import { restoreTopUp } from './top-up-request';

jest.mock('./current-session', () => ({ currentSession: jest.fn() }));
jest.mock('./top-up-request', () => ({ restoreTopUp: jest.fn() }));

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG_1', ['ORGANIZATION_ADMIN']);

/**
 * Reading the wallet, and parsing the top-up form. Mirrors
 * `drivers.spec.ts`/`assets.spec.ts` for the reads and `usage.spec.ts` for
 * the write parsing — this module designs nothing new, so its tests do not
 * either.
 */

const SESSION: WebSession = {
  subject: 'USR_1',
  username: 'manager',
  organizationId: 'ORG_1',
  accessToken: ACCESS_TOKEN_VALUE,
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
};

const ENV = {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
};

beforeEach(() => {
  Object.assign(process.env, ENV);
});

function withFetch<T>(handler: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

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

const WALLET = {
  id: 'WLT_1',
  organizationId: 'ORG_1',
  currency: 'IRR',
  status: 'ACTIVE',
  ledgerBalanceMinor: '1000000',
  pendingBalanceMinor: '200000',
  availableBalanceMinor: '800000',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const HOLD = {
  id: 'HLD_1',
  walletId: WALLET.id,
  amountMinor: '200000',
  currency: WALLET.currency,
  status: 'ACTIVE',
  reference: 'ORD_1',
  referenceType: 'ORDER',
  placedAt: '2026-02-01T00:00:00.000Z',
};

const MAX_MINOR = '9223372036854775807';
const OVER_MAX = '9223372036854775808';

describe('the wallet', () => {
  it.each([
    ['0', '0', '0'],
    [MAX_MINOR, MAX_MINOR, '0'],
    [MAX_MINOR, '0', MAX_MINOR],
    [MAX_MINOR, '1', '9223372036854775806'],
  ])('preserves exact balances for %s minus %s', async (ledger, pending, available) => {
    const wallet = {
      ...WALLET,
      ledgerBalanceMinor: ledger,
      pendingBalanceMinor: pending,
      availableBalanceMinor: available,
    };
    expect(await withFetch(answering(wallet).impl, () => fetchWallet(SESSION))).toEqual({
      kind: 'OK',
      data: wallet,
    });
  });

  it.each([
    ['inflated available', '100', '10', '900'],
    ['one unit off above safe integer precision', MAX_MINOR, '1', MAX_MINOR],
    ['negative ledger', '-1', '0', '-1'],
    ['negative pending', '100', '-1', '101'],
    ['overdrawn wallet', '100', '101', '-1'],
    ['overflowing ledger', OVER_MAX, '1', MAX_MINOR],
    ['fractional ledger', '100.5', '10', '90'],
    ['fractional pending', '100', '10.5', '90'],
    ['fractional available', '100', '10', '90.5'],
    ['blank', '100', '', '100'],
    ['hexadecimal', '100', '0xa', '90'],
    ['padded', '100', '010', '90'],
    ['JSON number', 100, '10', '90'],
  ])('returns only MALFORMED and correlation for %s', async (_, ledger, pending, available) => {
    const { impl } = answering({
      ...WALLET,
      ledgerBalanceMinor: ledger,
      pendingBalanceMinor: pending,
      availableBalanceMinor: available,
    });
    expect(await withFetch(impl, () => fetchWallet(SESSION))).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it('checks the requested currency even when it is not the default', async () => {
    const usd = { ...WALLET, currency: 'USD' };
    const { impl, urls } = answering(usd);
    expect(await withFetch(impl, () => fetchWallet(SESSION, 'USD'))).toEqual({
      kind: 'OK',
      data: usd,
    });
    expect(new URL(urls[0]!).searchParams.get('currency')).toBe('USD');
    expect(await withFetch(answering(WALLET).impl, () => fetchWallet(SESSION, 'USD'))).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it('opens the caller’s own wallet, in the default currency', async () => {
    const { impl, urls } = answering(WALLET);
    const result = await withFetch(impl, () => fetchWallet(SESSION));
    expect(result.kind).toBe('OK');
    expect(new URL(urls[0]!).pathname).toBe('/v1/wallets/me');
    expect(new URL(urls[0]!).searchParams.get('currency')).toBe('IRR');
  });

  it('keeps the three balances, as strings', async () => {
    const { impl } = answering(WALLET);
    const result = await withFetch(impl, () => fetchWallet(SESSION));
    expect(result.kind).toBe('OK');
    if (result.kind !== 'OK') return;
    expect(result.data.availableBalanceMinor).toBe('800000');
    expect(typeof result.data.availableBalanceMinor).toBe('string');
  });

  it('separates a refusal from an outage', async () => {
    const forbidden = answering({}, 403);
    expect((await withFetch(forbidden.impl, () => fetchWallet(SESSION))).kind).toBe('FORBIDDEN');

    const broken = answering({}, 503);
    const result = await withFetch(broken.impl, () => fetchWallet(SESSION));
    expect(result.kind).toBe('UNAVAILABLE');
    if (result.kind === 'UNAVAILABLE') expect(result.status).toBe(503);
  });
});

describe('escrow holds', () => {
  it.each(['1', MAX_MINOR])('accepts a positive hold of %s minor units', async (amountMinor) => {
    const hold = { ...HOLD, amountMinor };
    const { impl } = answering({ items: [hold] });
    expect(await withFetch(impl, () => fetchHolds(SESSION, WALLET.id))).toEqual({
      kind: 'OK',
      data: { items: [{ ...hold, resolvedAt: null, resolutionNote: null }] },
    });
  });

  it.each(['0', '-1', '1.5', '1e3', ' 1', '01', OVER_MAX, '9'.repeat(100), 1])(
    'rejects the entire holds page for invalid amount %p',
    async (amountMinor) => {
      const { impl } = answering({ items: [HOLD, { ...HOLD, id: 'HLD_2', amountMinor }] });
      expect(await withFetch(impl, () => fetchHolds(SESSION, WALLET.id))).toEqual({
        kind: 'MALFORMED',
        correlationId: expect.any(String),
      });
    },
  );

  it('accepts a matching hold in the selected wallet currency only', async () => {
    const usd = { ...HOLD, currency: 'USD' };
    const { impl } = answering({ items: [usd] });
    expect(
      await withFetch(impl, () => fetchHolds(SESSION, WALLET.id, 'ACTIVE', 'USD')),
    ).toMatchObject({
      kind: 'OK',
      data: { items: [usd] },
    });
    expect(await withFetch(impl, () => fetchHolds(SESSION, WALLET.id))).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it('reads via the wallet-scoped endpoint, encoding the id', async () => {
    const { impl, urls } = answering({ items: [] });
    await withFetch(impl, () => fetchHolds(SESSION, 'WLT/../secret'));
    expect(new URL(urls[0]!).pathname).toBe('/v1/wallets/WLT%2F..%2Fsecret/holds');
  });

  it('sends the status filter only when the caller set one', async () => {
    const { impl, urls } = answering({ items: [] });
    await withFetch(impl, () => fetchHolds(SESSION, 'WLT_1'));
    expect(new URL(urls[0]!).searchParams.has('status')).toBe(false);

    const { impl: impl2, urls: urls2 } = answering({ items: [] });
    await withFetch(impl2, () => fetchHolds(SESSION, 'WLT_1', 'ACTIVE'));
    expect(new URL(urls2[0]!).searchParams.get('status')).toBe('ACTIVE');
  });
});

describe('wallet page response isolation', () => {
  const refreshed = {
    ...SESSION,
    accessToken: actingAccessToken('ORG_2', ['OPERATOR'], {
      org_ids: ['ORG_1', 'ORG_2'],
      org_roles: ['ORG_1:OPERATOR', 'ORG_2:OPERATOR'],
    }),
  };
  const walletPath = '/v1/wallets/me?currency=IRR';
  const holdsPath = `/v1/wallets/${WALLET.id}/holds`;

  it('accepts each organization’s wallet under its own pin with the same refreshed token', async () => {
    for (const wallet of [WALLET, { ...WALLET, id: 'WLT_2', organizationId: 'ORG_2' }]) {
      const { organizationId } = wallet;
      const { impl } = answering(wallet);
      expect(await withFetch(impl, () => fetchWallet({ ...refreshed, organizationId }))).toEqual({
        kind: 'OK',
        data: wallet,
      });
    }
  });

  it.each([
    [
      'foreign USD wallet on an IRR request',
      SESSION,
      { ...WALLET, organizationId: 'ORG_2', currency: 'USD' },
    ],
    [
      'token default differs from the session pin',
      refreshed,
      { ...WALLET, organizationId: 'ORG_2' },
    ],
    ['previous wallet after a switch', { ...refreshed, organizationId: 'ORG_2' }, WALLET],
    ['wrong currency', SESSION, { ...WALLET, currency: 'USD' }],
    ['inconsistent balances', SESSION, { ...WALLET, availableBalanceMinor: '900000' }],
    ['fractional balance', SESSION, { ...WALLET, pendingBalanceMinor: '1.5' }],
    ['fractional hold in mixed holds', SESSION, WALLET, { amountMinor: '1.5' }],
    ['wrong wallet in mixed holds', SESSION, WALLET, { walletId: 'WLT_2' }],
    ['wrong currency in mixed holds', SESSION, WALLET, { currency: 'USD' }],
  ] as const)(
    'stops all further reads and top-up restoration on %s',
    async (...[, session, wallet, mismatch]) => {
      jest.mocked(currentSession).mockResolvedValue(session);
      jest.mocked(restoreTopUp).mockClear();
      const paths: string[] = [];
      const organizations: (string | null)[] = [];
      let correlationId: string | null = null;
      const gateway: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        paths.push(url.pathname + url.search);
        const headers = new Headers(init?.headers);
        organizations.push(headers.get('x-organization-id'));
        correlationId = headers.get('x-correlation-id');
        return Response.json(
          paths.length === 1
            ? wallet
            : {
                items: [HOLD, { ...HOLD, id: 'HLD_2', ...mismatch }, { ...HOLD, id: 'HLD_3' }],
              },
        );
      };

      const page = await withFetch(gateway, () =>
        WalletPage({ searchParams: Promise.resolve({}) }),
      );
      expect(paths).toEqual(mismatch ? [walletPath, holdsPath] : [walletPath]);
      expect(organizations).toEqual(paths.map(() => session.organizationId));
      expect(restoreTopUp).not.toHaveBeenCalled();
      expect(correlationId).toBeTruthy();
      // The error shell must not schedule an organization lookup during rendering.
      expect(page.props.topBar.props.organizationName).toBe('سازمان فعال');
      expect(page.props.children.props).toEqual({
        title: expect.any(String),
        code: 'CONTRACT_MISMATCH',
        correlationId,
      });
    },
  );
});

describe('transaction history', () => {
  const outgoing = {
    id: 'TXN_1',
    organizationId: 'ORG_1',
    counterpartyOrganizationId: 'ORG_2',
    transactionType: 'MARKETPLACE_ORDER',
    status: 'DISPUTED',
    netAmountMinor: '0',
    currency: 'IRR',
    occurredAt: '2026-02-01T00:00:00.000Z',
  };
  const foreign = {
    ...outgoing,
    id: 'TXN_2',
    organizationId: 'ORG_3',
    disputeReason: 'private reason',
  };
  const incoming = { ...foreign, counterpartyOrganizationId: 'ORG_1' };
  const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };

  it.each([false, true])(
    'rejects an entire mixed page including its cursor (incoming %s)',
    async (includeIncoming) => {
      const { impl } = answering({
        items: [outgoing, foreign],
        nextCursor: 'private',
        hasMore: true,
      });
      expect(await withFetch(impl, () => fetchTransactions(SESSION, { includeIncoming }))).toEqual(
        malformed,
      );
    },
  );

  it('requires explicit incoming scope even for platform readers', async () => {
    const session = { ...SESSION, accessToken: actingAccessToken('ORG_1', ['UNION_ADMIN']) };
    const { impl, urls } = answering({ items: [outgoing, incoming] });
    expect(await withFetch(impl, () => fetchTransactions(session))).toEqual(malformed);
    expect(new URL(urls[0]!).searchParams.has('includeIncoming')).toBe(false);
    const result = await withFetch(impl, () =>
      fetchTransactions(session, { includeIncoming: true }),
    );
    expect(new URL(urls[1]!).searchParams.get('includeIncoming')).toBe('true');
    expect(result).toMatchObject({
      kind: 'OK',
      data: { items: [{ id: 'TXN_1' }, { id: 'TXN_2' }] },
    });
  });

  it('rejects an outgoing page from the previous pin even when the new tenant is payee', async () => {
    const accessToken = actingAccessToken('ORG_1', [], {
      org_ids: ['ORG_1', 'ORG_2'],
      org_roles: ['ORG_1:ORGANIZATION_ADMIN', 'ORG_2:ORGANIZATION_ADMIN'],
    });
    const session = { ...SESSION, accessToken, organizationId: 'ORG_2' };
    const { impl } = answering({ items: [outgoing] });
    expect(await withFetch(impl, () => fetchTransactions(session))).toEqual(malformed);
    expect(
      (await withFetch(impl, () => fetchTransactions(session, { includeIncoming: true }))).kind,
    ).toBe('OK');
  });

  it('rejects missing payer evidence', async () => {
    const { impl } = answering({ items: [{ ...incoming, organizationId: undefined }] });
    expect(
      await withFetch(impl, () => fetchTransactions(SESSION, { includeIncoming: true })),
    ).toEqual(malformed);
  });

  it('vetoes an auditor even with a platform grant', async () => {
    const session = {
      ...SESSION,
      accessToken: actingAccessToken('ORG_1', ['AUDITOR', 'SYSTEM_ADMIN']),
    };
    const { impl, urls } = answering({ items: [outgoing] });
    expect(await withFetch(impl, () => fetchTransactions(session))).toEqual({ kind: 'FORBIDDEN' });
    expect(urls).toHaveLength(0);
  });

  it('asks the gateway, with only the filters the caller set', async () => {
    const { impl, urls } = answering({ items: [], nextCursor: null, hasMore: false });
    await withFetch(impl, () => fetchTransactions(SESSION, { status: 'SETTLED' }));
    const url = new URL(urls[0]!);
    expect(url.pathname).toBe('/v1/transactions');
    expect(url.searchParams.get('status')).toBe('SETTLED');
    expect(url.searchParams.get('limit')).toBe('20');
  });

  it('drops the audit actor and counterparty, keeps what the row shows', async () => {
    const { impl } = answering({
      items: [
        {
          id: 'TXN_1',
          organizationId: 'ORG_1',
          transactionType: 'MARKETPLACE_ORDER',
          status: 'SETTLED',
          grossAmountMinor: '1000000',
          commissionAmountMinor: '100000',
          netAmountMinor: '900000',
          currency: 'IRR',
          occurredAt: '2026-02-01T00:00:00.000Z',
          sourceType: null,
          sourceReference: null,
          disputeReason: null,
          settledAt: '2026-02-02T00:00:00.000Z',
          failureReason: null,
          createdBy: 'USR_2',
          counterpartyOrganizationId: 'ORG_9',
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    const result = await withFetch(impl, () => fetchTransactions(SESSION));
    expect(result.kind).toBe('OK');
    if (result.kind !== 'OK') return;
    expect(JSON.stringify(result.data)).not.toContain('createdBy');
    expect(JSON.stringify(result.data)).not.toContain('counterpartyOrganizationId');
    expect(JSON.stringify(result.data)).not.toContain('organizationId');
    expect(JSON.stringify(result.data)).not.toContain('commissionAmountMinor');
  });

  describe('the gross amount', () => {
    const row = (gross: unknown) => ({
      id: 'TXN_1',
      organizationId: 'ORG_1',
      counterpartyOrganizationId: null,
      transactionType: 'MARKETPLACE_ORDER',
      status: 'HELD',
      ...(gross === undefined ? {} : { grossAmountMinor: gross }),
      netAmountMinor: '0',
      currency: 'IRR',
      occurredAt: '2026-02-01T00:00:00.000Z',
    });
    const read = async (gross: unknown) => {
      const { impl } = answering({ items: [row(gross)], nextCursor: null, hasMore: false });
      return withFetch(impl, () => fetchTransactions(SESSION));
    };

    // #824 r1, F2: dropped here, every HELD read as proven escrow.
    it.each([[true], [false]])('keeps heldProven %s as the API sent it', async (heldProven) => {
      const { impl } = answering({
        items: [{ ...row('1'), heldProven }],
        nextCursor: null,
        hasMore: false,
      });
      const result = await withFetch(impl, () => fetchTransactions(SESSION));
      expect(result).toMatchObject({ kind: 'OK', data: { items: [{ heldProven }] } });
    });

    it('keeps the gross as the string the API sent, beside the zero net', async () => {
      const result = await read('9007199254740993123');
      expect(result.kind).toBe('OK');
      if (result.kind !== 'OK') return;
      expect(result.data.items[0]).toMatchObject({
        grossAmountMinor: '9007199254740993123',
        netAmountMinor: '0',
      });
    });

    it('reads an absent gross as null, not as zero', async () => {
      const result = await read(undefined);
      expect(result.kind).toBe('OK');
      if (result.kind !== 'OK') return;
      expect(result.data.items[0]?.grossAmountMinor).toBeNull();
    });

    it.each([[5000000], ['5e6'], ['1.5'], [''], ['١٢٣']])(
      'refuses a gross that is not whole minor units as a string (%p)',
      async (gross) => {
        const result = await read(gross);
        expect(result.kind).not.toBe('OK');
      },
    );
  });
});

describe('the payment provider disclosure', () => {
  it('reads it plainly, including the simulated flag', async () => {
    const { impl, urls } = answering({
      provider: 'mock',
      simulated: true,
    });
    const result = await withFetch(impl, () => fetchPaymentProvider(SESSION));
    expect(new URL(urls[0]!).pathname).toBe('/v1/wallets/provider');
    expect(result.kind).toBe('OK');
    if (result.kind === 'OK') expect(result.data.simulated).toBe(true);
  });

  it('does not keep the service’s English notice: only the flag the page words itself from', async () => {
    const { impl } = answering({
      provider: 'mock',
      simulated: true,
      notice: 'Simulated payment provider. No bank connection, no real funds, no custody of money.',
    });
    const result = await withFetch(impl, () => fetchPaymentProvider(SESSION));
    expect(result.kind).toBe('OK');
    expect(JSON.stringify(result)).not.toContain('Simulated payment provider');
  });

  it('fails closed: a disclosure without the flag is malformed, so the top-up is withheld', async () => {
    const { impl } = answering({ provider: 'mock', notice: 'Simulated payment provider.' });
    const result = await withFetch(impl, () => fetchPaymentProvider(SESSION));
    expect(result.kind).toBe('MALFORMED');
  });
});

describe('topping up', () => {
  it('reads the amount as a string, defaulting an absent field to empty', () => {
    const form = new FormData();
    form.set('amountMinor', '1000000');
    expect(topUpFormValues(form)).toEqual({ amountMinor: '1000000' });
  });

  it('requires an amount', () => {
    const parsed = parseTopUpForm({ amountMinor: '' });
    expect(parsed).toMatchObject({ ok: false, fieldErrors: { amountMinor: 'مبلغ را وارد کنید' } });
  });

  it('parses Persian digits and grouping into plain minor units', () => {
    const parsed = parseTopUpForm({ amountMinor: '۱٬۰۰۰٬۰۰۰' });
    expect(parsed).toMatchObject({ ok: true, request: { amountMinor: '1000000' } });
  });

  it('refuses a zero or negative amount', () => {
    expect(parseTopUpForm({ amountMinor: '0' })).toMatchObject({
      ok: false,
      fieldErrors: { amountMinor: 'مبلغ باید بیشتر از صفر باشد' },
    });
  });

  it('refuses text that is not an amount, keeping what was typed as the error, not a crash', () => {
    const parsed = parseTopUpForm({ amountMinor: 'not a number' });
    expect(parsed.ok).toBe(false);
  });

  it('names a path for the one field the form posts', () => {
    for (const field of Object.keys(EMPTY_TOP_UP_FORM)) {
      expect(TOP_UP_FIELD_MAPPING.paths[field]).toBe(field);
    }
  });

  it('translates the positive-amount sentence wallet.controller.ts actually emits', () => {
    expect(TOP_UP_FIELD_MAPPING.messages?.['A top-up must be positive']).toBeDefined();
  });
});
