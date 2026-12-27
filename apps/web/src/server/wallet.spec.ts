/**
 * @jest-environment node
 */
import responses from '../../../../packages/testing/fixtures/wallet-top-up-responses.json';
import {
  fetchHolds,
  fetchPaymentProvider,
  fetchTransactions,
  fetchWallet,
  parseTopUpForm,
  topUpFormValues,
  topUpWallet,
  TOP_UP_FIELD_MAPPING,
  TRANSACTIONS_PER_PAGE,
} from './wallet';
import { EMPTY_TOP_UP_FORM } from '@/lib/wallet-fields';
import type { WebSession } from './session';
import { signedTopUp } from '@/test/top-up-receipt';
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
  RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['parts'] }),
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
  id: 'WLT_00000000000000000000000001',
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

  it('rejects unsupported currencies even if the request and response match', async () => {
    const usd = { ...WALLET, currency: 'USD' };
    const { impl, urls } = answering(usd);
    expect(await withFetch(impl, () => fetchWallet(SESSION, 'USD'))).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
    expect(new URL(urls[0]!).searchParams.get('currency')).toBe('USD');
    expect(await withFetch(answering(WALLET).impl, () => fetchWallet(SESSION, 'USD'))).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it.each([
    ['0', '0', '0'],
    ['100', '100', '0'],
    ['9223372036854775807', '1', '9223372036854775806'],
  ])('reconciles %s = %s + %s exactly', async (ledger, pending, available) => {
    const data = {
      ...WALLET,
      ledgerBalanceMinor: ledger,
      pendingBalanceMinor: pending,
      availableBalanceMinor: available,
    };
    const { impl } = answering(data);
    expect(await withFetch(impl, () => fetchWallet(SESSION))).toEqual({ kind: 'OK', data });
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

  it.each([
    { organizationId: 'ORG_2' },
    { currency: 'USD' },
    { id: 'WLT/../secret' },
    { availableBalanceMinor: '1.50' },
    { ledgerBalanceMinor: '100', pendingBalanceMinor: '30', availableBalanceMinor: '999' },
    { ledgerBalanceMinor: '100', pendingBalanceMinor: '101', availableBalanceMinor: '-1' },
    { ledgerBalanceMinor: '100', pendingBalanceMinor: '-1', availableBalanceMinor: '101' },
    { ledgerBalanceMinor: '01000000' },
    { pendingBalanceMinor: '1'.repeat(20) },
    {
      ledgerBalanceMinor: '9223372036854775808',
      pendingBalanceMinor: '1',
      availableBalanceMinor: '9223372036854775807',
    },
    {
      ledgerBalanceMinor: '9223372036854775807',
      pendingBalanceMinor: '1',
      availableBalanceMinor: '9223372036854775807',
    },
  ])('rejects a mismatched or malformed wallet %j', async (changes) => {
    const { impl } = answering({ ...WALLET, ...changes });
    expect(await withFetch(impl, () => fetchWallet(SESSION))).toMatchObject({ kind: 'MALFORMED' });
  });

  it('withholds unsupported wallet currencies even when the response matches the request', async () => {
    const { impl } = answering({ ...WALLET, currency: 'USD' });
    expect((await withFetch(impl, () => fetchWallet(SESSION, 'USD'))).kind).toBe('MALFORMED');
    expect((await withFetch(answering(WALLET).impl, () => fetchWallet(SESSION, 'EUR'))).kind).toBe(
      'MALFORMED',
    );
  });

  it.each(['organizationId', 'currency'])('rejects a wallet missing %s', async (field) => {
    const { impl } = answering({ ...WALLET, [field]: undefined });
    const result = await withFetch(impl, () => fetchWallet(SESSION));
    expect(result.kind).toBe('MALFORMED');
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
  const hold = {
    id: 'HLD_00000000000000000000000001',
    walletId: WALLET.id,
    amountMinor: '50000',
    currency: WALLET.currency,
    status: 'ACTIVE',
    reference: 'TEST',
    referenceType: 'TEST',
    placedAt: WALLET.createdAt,
  };

  it.each(['1', '9223372036854775807'])('preserves hold amount %s exactly', async (amountMinor) => {
    const item = { ...hold, amountMinor };
    const { impl } = answering({ items: [item] });
    const result = await withFetch(impl, () => fetchHolds(SESSION, WALLET.id));
    expect(result).toMatchObject({ kind: 'OK', data: { items: [item] } });
  });

  it.each([
    ['another wallet', { walletId: 'WLT_00000000000000000000000002' }],
    ['another currency', { currency: 'USD' }],
    ['negative amount', { amountMinor: '-1' }],
    ['zero', { amountMinor: '0' }],
    ['leading zero', { amountMinor: '01' }],
    ['overflow', { amountMinor: '9223372036854775808' }],
    ['oversized input', { amountMinor: '9'.repeat(5_000) }],
  ])('rejects the whole page when a later hold has %s', async (_case, changes) => {
    const other = { ...hold, id: 'HLD_00000000000000000000000002', ...changes };
    const { impl } = answering({ items: [hold, other] });
    const result = await withFetch(impl, () => fetchHolds(SESSION, WALLET.id));
    expect(result).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
  });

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
      const { impl } = answering({
        items: [HOLD, { ...HOLD, id: 'HLD_00000000000000000000000002', amountMinor }],
      });
      expect(await withFetch(impl, () => fetchHolds(SESSION, WALLET.id))).toEqual({
        kind: 'MALFORMED',
        correlationId: expect.any(String),
      });
    },
  );

  it('rejects an unsupported hold currency even if explicitly selected', async () => {
    const usd = { ...HOLD, currency: 'USD' };
    const { impl } = answering({ items: [usd] });
    expect(
      await withFetch(impl, () => fetchHolds(SESSION, WALLET.id, 'ACTIVE', 'USD')),
    ).toMatchObject({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
    expect(await withFetch(impl, () => fetchHolds(SESSION, WALLET.id))).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it('reads holds through the requested wallet’s endpoint', async () => {
    const { impl, urls } = answering({ items: [hold] });
    const result = await withFetch(impl, () => fetchHolds(SESSION, WALLET.id));
    expect(result).toMatchObject({ kind: 'OK', data: { items: [hold] } });
    expect(urls).toEqual([`${ENV.API_GATEWAY_URL}/v1/wallets/${WALLET.id}/holds`]);
  });

  it('refuses traversal in the decoded wallet id before sending a request', async () => {
    const { impl, urls } = answering({ items: [] });
    const result = await withFetch(impl, () => fetchHolds(SESSION, 'WLT/../secret'));
    expect(result).toEqual({ kind: 'FORBIDDEN' });
    expect(urls).toHaveLength(0);
  });

  it('sends the status filter only when the caller set one', async () => {
    const { impl, urls } = answering({ items: [] });
    await withFetch(impl, () => fetchHolds(SESSION, WALLET.id));
    expect(new URL(urls[0]!).searchParams.has('status')).toBe(false);

    const { impl: impl2, urls: urls2 } = answering({ items: [] });
    await withFetch(impl2, () => fetchHolds(SESSION, WALLET.id, 'ACTIVE'));
    expect(new URL(urls2[0]!).searchParams.get('status')).toBe('ACTIVE');
  });
});

describe('wallet page response isolation', () => {
  const refreshed = {
    ...SESSION,
    accessToken: actingAccessToken('ORG_2', ['ORGANIZATION_ADMIN'], {
      org_ids: ['ORG_1', 'ORG_2'],
      org_roles: ['ORG_1:ORGANIZATION_ADMIN', 'ORG_2:ORGANIZATION_ADMIN'],
    }),
  };
  const walletPath = '/v1/wallets/me?currency=IRR';
  const holdsPath = `/v1/wallets/${WALLET.id}/holds`;

  it('accepts each organization’s wallet under its own pin with the same refreshed token', async () => {
    for (const wallet of [
      WALLET,
      { ...WALLET, id: 'WLT_00000000000000000000000002', organizationId: 'ORG_2' },
    ]) {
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
    [
      'wrong wallet in mixed holds',
      SESSION,
      WALLET,
      { walletId: 'WLT_00000000000000000000000002' },
    ],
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

describe('wallet top-up', () => {
  const request = { amountMinor: '50000' };
  const submissionId = 'sub_00000000000000000000000001';
  const balances = {
    ledgerBalanceMinor: '50100',
    pendingBalanceMinor: '30',
    availableBalanceMinor: '50070',
  };

  const receipt = {
    balances,
    paymentIntentId: 'PAY_00000000000000000000000001',
    transactionId: 'TXN_00000000000000000000000002',
    journalId: 'JRN_00000000000000000000000003',
    status: 'CAPTURED',
    ...request,
    currency: WALLET.currency,
    provider: 'mock',
    simulated: true,
    failureReason: null,
  };
  const decline = {
    ...receipt,
    status: 'FAILED',
    transactionId: null,
    journalId: null,
    balances: null,
    failureReason: 'CAPTURE_DECLINED',
  };

  const sign = (body: Record<string, unknown>, token = ACCESS_TOKEN_VALUE) =>
    signedTopUp(body, token, WALLET.organizationId, WALLET.id, submissionId);
  const refreshed = actingAccessToken('ORG_1', ['ORGANIZATION_ADMIN'], { jti: 'refresh' });

  // Consume the exact controller responses asserted by payment-resume.spec.ts.
  it.each(responses)(
    'requires the controller’s v2 layout and current credential for $receipt.status and replay',
    async ({ receipt: wire, proof, refreshedProof }) => {
      process.env.OIDC_ISSUER_URL = `${ENV.OIDC_ISSUER_URL}/`;
      const submit = (accessToken: string, body: Record<string, unknown>) =>
        topUpWallet(
          { ...SESSION, accessToken },
          WALLET.id,
          { amountMinor: wire.amountMinor },
          submissionId,
          answering(body, 201).impl,
        );
      const expected = wire.status === 'CAPTURED' ? 'CREATED' : 'DECLINED';
      const oldTag = 'rasta:wallet-top-up:v1';
      for (const [token, current, other] of [
        [ACCESS_TOKEN_VALUE, proof, refreshedProof],
        [refreshed, refreshedProof, proof],
      ] as const) {
        const body = { ...wire, receiptProof: current };
        const fixture = [
          wire,
          token,
          WALLET.organizationId,
          WALLET.id,
          submissionId,
          ENV.OIDC_ISSUER_URL,
          SESSION.subject,
        ] as const;
        expect(signedTopUp(...fixture)).toStrictEqual(body);
        const result = await submit(token, body);
        expect(result.kind).toBe(expected);
        expect(result).not.toHaveProperty('data.receiptProof');
        if (result.kind === 'DECLINED') expect(result).not.toHaveProperty('data');

        // Isolate tag and order changes even when the scope and signing key still match.
        for (const altered of [
          { ...body, receiptProof: other },
          signedTopUp(...fixture, { tag: oldTag }),
          signedTopUp(...fixture, { amountFirst: true }),
          signedTopUp(...fixture, { tag: oldTag, amountFirst: true }),
          { ...body, paymentIntentId: 'PAY_00000000000000000000000009' },
          wire.balances
            ? {
                ...body,
                balances: {
                  ...wire.balances,
                  ledgerBalanceMinor: '2501',
                  availableBalanceMinor: '2501',
                },
              }
            : { ...body, failureReason: 'DECLINED' },
        ]) {
          const rejected = await submit(token, altered);
          expect(rejected.kind).toBe('UNKNOWN_OUTCOME');
          expect(rejected).not.toHaveProperty('data');
        }
      }
    },
  );

  it.each([receipt, decline])(
    'rejects equal-amount swaps and tampering for $status',
    async (body) => {
      const signed = sign(body);
      for (const swapped of [
        signedTopUp(body, ACCESS_TOKEN_VALUE, 'ORG_2', WALLET.id, submissionId),
        signedTopUp(body, ACCESS_TOKEN_VALUE, WALLET.organizationId, 'WLT_2', submissionId),
        signedTopUp(body, ACCESS_TOKEN_VALUE, WALLET.organizationId, WALLET.id, 'sub_other'),
        signedTopUp(
          body,
          ACCESS_TOKEN_VALUE,
          WALLET.organizationId,
          WALLET.id,
          submissionId,
          'https://other.invalid',
        ),
        signedTopUp(
          body,
          ACCESS_TOKEN_VALUE,
          WALLET.organizationId,
          WALLET.id,
          submissionId,
          ENV.OIDC_ISSUER_URL,
          'USR_2',
        ),
        body,
        { ...signed, receiptProof: 'invalid' },
        {
          ...signed,
          receiptProof: Buffer.from(String(signed.receiptProof), 'hex').toString('base64url'),
        },
        { ...signed, receiptProof: String(signed.receiptProof).toUpperCase() },
        { ...signed, receiptProof: String(signed.receiptProof) + '0' },
        { ...signed, paymentIntentId: 'PAY_00000000000000000000000009' },
        { ...signed, receiptProof: sign(body === receipt ? decline : receipt).receiptProof },
        body === receipt
          ? {
              ...signed,
              balances: {
                ...balances,
                ledgerBalanceMinor: '50101',
                availableBalanceMinor: '50071',
              },
            }
          : { ...signed, failureReason: 'DECLINED' },
      ]) {
        const result = await topUpWallet(
          SESSION,
          WALLET.id,
          request,
          submissionId,
          answering(swapped, 201).impl,
        );
        expect(result.kind).toBe('UNKNOWN_OUTCOME');
      }
    },
  );

  it.each([receipt, decline])(
    'requires a fresh proof on an authenticated $status retry',
    async (body) => {
      const session = { ...SESSION, accessToken: refreshed };
      const retry = (token: string) =>
        topUpWallet(
          session,
          WALLET.id,
          request,
          submissionId,
          answering(sign(body, token), 201).impl,
        );
      expect((await retry(ACCESS_TOKEN_VALUE)).kind).toBe('UNKNOWN_OUTCOME');
      const result = await retry(refreshed);
      expect(result.kind).toBe(body === receipt ? 'CREATED' : 'DECLINED');
      expect(result).not.toHaveProperty('data.receiptProof');
    },
  );

  it('accepts a reconciled capture bound to this wallet and submission', async () => {
    const { impl } = answering(
      sign({
        ...receipt,
        balances,
        organizationId: WALLET.organizationId,
        walletId: WALLET.id,
        submissionId,
        idempotencyKey: submissionId,
      }),
      201,
    );
    expect(await topUpWallet(SESSION, WALLET.id, request, submissionId, impl)).toMatchObject({
      kind: 'CREATED',
      data: { status: 'CAPTURED', balances },
    });
  });

  it.each([
    'DECLINED',
    'PROVIDER_DECLINED',
    'INSUFFICIENT_FUNDS',
    'ISSUER_TIMEOUT',
    'NOT_PERMITTED',
    'PROVIDER_UNAVAILABLE',
    'UNSUPPORTED_DIRECTIVE',
    'CAPTURE_DECLINED',
    'WALLET_BALANCE_LIMIT',
    'CAPTURE_NOT_CREDITED',
  ])('returns only the terminal decline and tracking code for %s', async (failureReason) => {
    const { impl } = answering(sign({ ...decline, failureReason }), 201);
    expect(await topUpWallet(SESSION, WALLET.id, request, submissionId, impl)).toEqual({
      kind: 'DECLINED',
      correlationId: expect.any(String),
    });
  });

  it.each([
    { failureReason: undefined },
    { failureReason: null },
    { failureReason: 'UNKNOWN' },
    { failureReason: 'CAPTURED_REFUND_UNKNOWN' },
    { failureReason: 'CAPTURED_NOT_CREDITED' },
    { failureReason: 'REFUND_UNKNOWN' },
    { failureReason: 'ALREADY_REFUNDED' },
    { failureReason: 'FUTURE_DECLINE' },
    { failureReason: 'sensitive text' },
    { failureReason: 'A'.repeat(65) },
    { transactionId: receipt.transactionId },
    { journalId: receipt.journalId },
    { transactionId: undefined },
    { journalId: undefined },
    { balances },
    { balances: undefined },
    { paymentIntentId: receipt.transactionId },
    { amountMinor: '50001' },
    { currency: 'USD' },
    { simulated: false },
    { provider: 'unrecognized' },
  ])('keeps an unverifiable failure unresolved %j', async (changes) => {
    const { impl } = answering(sign({ ...decline, ...changes }), 201);
    const result = await topUpWallet(SESSION, WALLET.id, request, submissionId, impl);
    expect(result.kind).toBe('UNKNOWN_OUTCOME');
  });

  it.each([
    { organizationId: 'ORG_2' },
    { walletId: 'WLT_00000000000000000000000002' },
    { submissionId: 'sub_other' },
    { idempotencyKey: 'sub_other' },
  ])('rejects a conflicting binding on either terminal response %j', async (changes) => {
    for (const outcome of [receipt, decline]) {
      const { impl } = answering(sign({ ...outcome, ...changes }), 201);
      const result = await topUpWallet(SESSION, WALLET.id, request, submissionId, impl);
      expect(result.kind).toBe('UNKNOWN_OUTCOME');
    }
  });

  it('refuses traversal before sending a write, even if fetch would return a receipt', async () => {
    const { impl, urls } = answering(receipt, 201);
    const result = await topUpWallet(SESSION, 'WLT/../secret', request, submissionId, impl);
    expect(result.kind).toBe('FORBIDDEN');
    expect(urls).toHaveLength(0);
  });

  it('accepts a matching capture when the service omits failureReason', async () => {
    const { impl } = answering(sign({ ...receipt, failureReason: undefined }), 201);
    const result = await topUpWallet(SESSION, WALLET.id, request, submissionId, impl);
    expect(result).toMatchObject({ kind: 'CREATED', data: receipt });
  });

  it.each([
    { amountMinor: '50001' },
    { currency: 'USD' },
    { provider: 'unrecognized' },
    { simulated: false },
    { journalId: receipt.transactionId },
    { status: 'FAILED' },
    { failureReason: 'DECLINED' },
    { failureReason: 'CAPTURE_DECLINED' },
    { balances: null },
    { balances: { ...balances, availableBalanceMinor: '999' } },
    { balances: { ...balances, availableBalanceMinor: '1.50' } },
  ])('leaves a contradictory receipt unconfirmed %j', async (changes) => {
    const { impl } = answering(sign({ ...receipt, ...changes }), 201);
    const result = await topUpWallet(SESSION, WALLET.id, request, submissionId, impl);
    expect(result.kind).toBe('UNKNOWN_OUTCOME');
  });

  it.each(['paymentIntentId', 'transactionId', 'journalId', 'currency', 'simulated', 'balances'])(
    'keeps the outcome unknown for a 201 receipt missing %s',
    async (field) => {
      const { impl, urls } = answering(sign({ ...receipt, [field]: undefined }), 201);
      const result = await topUpWallet(SESSION, WALLET.id, request, submissionId, impl);
      expect(urls).toEqual([`${ENV.API_GATEWAY_URL}/v1/wallets/${WALLET.id}/top-up`]);
      expect(result.kind).toBe('UNKNOWN_OUTCOME');
    },
  );
});

describe('transaction history', () => {
  const payer = 'ORG-TEST-A';
  const other = 'ORG-TEST-B';
  const reader = {
    ...SESSION,
    organizationId: payer,
    accessToken: actingAccessToken(other, [], {
      org_ids: [payer, other],
      org_roles: [`${payer}:ORGANIZATION_ADMIN`, `${other}:OPERATOR`],
    }),
  };
  const outgoing = {
    id: 'TXN-TEST-1',
    organizationId: payer,
    counterpartyOrganizationId: null,
    transactionType: 'MARKETPLACE_ORDER',
    businessLine: 'PARTS',
    status: 'HELD',
    netAmountMinor: '0',
    currency: 'IRR',
    occurredAt: '2026-02-01T00:00:00.000Z',
  };
  const incoming = {
    ...outgoing,
    id: 'TXN-TEST-2',
    organizationId: other,
    counterpartyOrganizationId: payer,
  };
  const foreign = { ...incoming, id: 'TXN-TEST-3', counterpartyOrganizationId: 'ORG-TEST-C' };
  const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };

  it.each([false, true])(
    'rejects an entire mixed page including its cursor (incoming %s)',
    async (includeIncoming) => {
      const { impl } = answering({
        items: [outgoing, foreign],
        nextCursor: foreign.id,
        hasMore: true,
      });
      expect(await withFetch(impl, () => fetchTransactions(reader, { includeIncoming }))).toEqual(
        malformed,
      );
    },
  );

  it('requires explicit incoming scope even for platform readers', async () => {
    const session = { ...reader, accessToken: actingAccessToken('ORG-TEST-A', ['UNION_ADMIN']) };
    const { impl, urls } = answering({
      items: [outgoing, incoming],
      nextCursor: null,
      hasMore: false,
    });
    expect(await withFetch(impl, () => fetchTransactions(session))).toEqual(malformed);
    expect(new URL(urls[0]!).searchParams.has('includeIncoming')).toBe(false);
    const result = await withFetch(impl, () =>
      fetchTransactions(session, { includeIncoming: true }),
    );
    expect(new URL(urls[1]!).searchParams.get('includeIncoming')).toBe('true');
    expect(result).toMatchObject({
      kind: 'OK',
      data: { items: [{ id: 'TXN-TEST-1' }, { id: 'TXN-TEST-2' }] },
    });
  });

  it('rejects an outgoing page from the previous pin even when the new tenant is payee', async () => {
    const accessToken = actingAccessToken('ORG-TEST-A', [], {
      org_ids: ['ORG-TEST-A', 'ORG-TEST-B'],
      org_roles: ['ORG-TEST-A:ORGANIZATION_ADMIN', 'ORG-TEST-B:ORGANIZATION_ADMIN'],
    });
    const session = { ...reader, accessToken, organizationId: 'ORG-TEST-B' };
    const { impl } = answering({
      items: [{ ...outgoing, counterpartyOrganizationId: other }],
      nextCursor: null,
      hasMore: false,
    });
    expect(await withFetch(impl, () => fetchTransactions(session))).toEqual(malformed);
    expect(
      (await withFetch(impl, () => fetchTransactions(session, { includeIncoming: true }))).kind,
    ).toBe('OK');
  });

  it('rejects missing payer evidence', async () => {
    const { impl } = answering({
      items: [{ ...incoming, organizationId: undefined }],
      nextCursor: null,
      hasMore: false,
    });
    expect(
      await withFetch(impl, () => fetchTransactions(reader, { includeIncoming: true })),
    ).toEqual(malformed);
  });

  it('vetoes an auditor even with a platform grant', async () => {
    const session = {
      ...reader,
      accessToken: actingAccessToken('ORG-TEST-A', ['AUDITOR'], {
        realm_access: { roles: ['SYSTEM_ADMIN'] },
      }),
    };
    const { impl, urls } = answering({ items: [outgoing], nextCursor: null, hasMore: false });
    expect(await withFetch(impl, () => fetchTransactions(session))).toEqual({ kind: 'FORBIDDEN' });
    expect(urls).toHaveLength(0);
  });

  const platformAdmin = {
    ...reader,
    accessToken: actingAccessToken(payer, ['OPERATOR'], {
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    }),
  };

  it.each([
    ['no pin even for a platform admin', { ...platformAdmin, organizationId: null }],
    ['revoked pin', { ...reader, accessToken: actingAccessToken(other, ['UNION_ADMIN']) }],
    ['administrator only elsewhere', { ...reader, organizationId: other }],
    [
      'auditor veto',
      {
        ...reader,
        accessToken: actingAccessToken(payer, ['AUDITOR', 'ORGANIZATION_ADMIN'], {
          realm_access: { roles: ['SYSTEM_ADMIN'] },
        }),
      },
    ],
  ] as const)('makes no request with %s', async (_reason, session) => {
    const { impl, urls } = answering({ items: [], nextCursor: null, hasMore: false });
    await withFetch(impl, async () => {
      const denied = { kind: 'FORBIDDEN' };
      expect(await fetchTransactions(session, { includeIncoming: true })).toEqual(denied);
      expect(await fetchWallet(session)).toEqual(denied);
      expect(await fetchHolds(session, WALLET.id)).toEqual(denied);
      expect(await fetchPaymentProvider(session)).toEqual(denied);
    });
    expect(urls).toEqual([]);
  });

  it.each([
    ['SYSTEM_ADMIN', platformAdmin],
    ['UNION_ADMIN', { ...reader, accessToken: actingAccessToken(payer, ['UNION_ADMIN']) }],
  ] as const)('keeps %s reads bound to the pinned party', async (_role, session) => {
    const ownPage = answering({ items: [outgoing], nextCursor: null, hasMore: false });
    const own = await withFetch(ownPage.impl, () => fetchTransactions(session));
    expect(own.kind).toBe('OK');
    const otherPage = answering({ items: [foreign], nextCursor: foreign.id, hasMore: true });
    const denied = await withFetch(otherPage.impl, () =>
      fetchTransactions(session, { includeIncoming: true }),
    );
    expect(denied).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
  });

  it.each([
    { transactionType: 'MAINTENANCE_SERVICE', businessLine: null },
    { transactionType: 'PROCUREMENT_ORDER' },
    { transactionType: 'UNKNOWN' },
    { businessLine: 'INSURANCE' },
    { businessLine: 'PROCUREMENT' },
    { businessLine: 'UNKNOWN' },
    { businessLine: undefined },
  ])('rejects the whole page for an out-of-scope incoming row %j', async (change) => {
    const { impl } = answering({
      items: [outgoing, { ...incoming, ...change }],
      nextCursor: incoming.id,
      hasMore: true,
    });
    const result = await withFetch(impl, () =>
      fetchTransactions(reader, { includeIncoming: true }),
    );
    expect(result).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
  });

  it.each(['PROCUREMENT_ORDER', 'MAINTENANCE_SERVICE', 'UNKNOWN'])(
    'does not forward the unavailable filter %s',
    async (transactionType) => {
      const { impl, urls } = answering({});
      expect(await withFetch(impl, () => fetchTransactions(reader, { transactionType }))).toEqual({
        kind: 'FORBIDDEN',
      });
      expect(urls).toHaveLength(0);
    },
  );

  it('keeps legacy top-ups in the requested scope without rendering line or party ids', async () => {
    const transactionType = 'WALLET_TOP_UP';
    const item = { ...outgoing, transactionType, businessLine: null };
    const { impl, urls } = answering({ items: [item], nextCursor: null, hasMore: false });
    const result = await withFetch(impl, () => fetchTransactions(reader, { transactionType }));
    expect(new URL(urls[0]!).searchParams.get('transactionType')).toBe(transactionType);
    expect(result).toMatchObject({ kind: 'OK', data: { items: [{ transactionType }] } });
    if (result.kind === 'OK') {
      for (const key of ['organizationId', 'counterpartyOrganizationId', 'businessLine']) {
        expect(result.data.items[0]).not.toHaveProperty(key);
      }
    }
    const mismatch = await withFetch(impl, () =>
      fetchTransactions(reader, { transactionType: 'MARKETPLACE_ORDER' }),
    );
    expect(mismatch.kind).toBe('MALFORMED');
  });

  it('asks the gateway, with only the filters the caller set', async () => {
    const { impl, urls } = answering({ items: [], nextCursor: null, hasMore: false });
    await withFetch(impl, () => fetchTransactions(reader, { status: 'SETTLED' }));
    const url = new URL(urls[0]!);
    expect(url.pathname).toBe('/v1/transactions');
    expect(url.searchParams.get('status')).toBe('SETTLED');
    expect(url.searchParams.get('limit')).toBe('20');
    expect(url.searchParams.has('includeIncoming')).toBe(false);
  });

  it('refuses a payment cursor before querying posted transactions', async () => {
    const { impl, urls } = answering({ items: [], nextCursor: null, hasMore: false });
    const result = await withFetch(impl, () => fetchTransactions(reader, { cursor: 'PAY-OTHER' }));
    expect(result).toEqual({ kind: 'FORBIDDEN' });
    expect(urls).toEqual([]);
  });

  it.each([
    ['repeated boundary', [outgoing], { cursor: outgoing.id }],
    ['duplicate row', [outgoing, outgoing], {}],
    ['different status', [outgoing], { status: 'SETTLED' }],
    [
      'over limit',
      Array.from({ length: TRANSACTIONS_PER_PAGE + 1 }, (_, i) => ({
        ...outgoing,
        id: `TXN-ROW-${i}`,
      })),
      {},
    ],
  ] as const)('rejects an invalid transaction page (%s)', async (_reason, rows, query) => {
    const { impl } = answering({ items: rows, nextCursor: null, hasMore: false });
    expect(await withFetch(impl, () => fetchTransactions(reader, query))).toEqual(malformed);
  });

  it('accepts both sides only on explicit opt-in with the pinned tenant credential', async () => {
    const { impl, urls } = answering({
      items: [outgoing, incoming],
      nextCursor: incoming.id,
      hasMore: true,
    });
    const request = jest.fn(impl);
    const result = await withFetch(request, () =>
      fetchTransactions(reader, { includeIncoming: true }),
    );
    expect(new URL(urls[0]!).searchParams.get('includeIncoming')).toBe('true');
    const headers = new Headers(request.mock.calls[0]?.[1]?.headers);
    expect(headers.get('X-Organization-Id')).toBe(payer);
    expect(headers.get('Authorization')).toBe(`Bearer ${reader.accessToken}`);
    expect(result).toMatchObject({
      kind: 'OK',
      data: {
        items: [{ id: outgoing.id }, { id: incoming.id }],
        nextCursor: incoming.id,
        hasMore: true,
      },
    });
  });

  it.each([
    ['incoming by default', incoming, {}],
    ['incoming disabled', incoming, { includeIncoming: false }],
    ['foreign even with incoming enabled', foreign, { includeIncoming: true }],
    ['missing payer', { ...incoming, organizationId: undefined }, { includeIncoming: true }],
    ['missing counterparty', { ...outgoing, counterpartyOrganizationId: undefined }, {}],
    ['invalid identifier', { ...outgoing, id: '../foreign' }, {}],
    ['wrong currency', { ...outgoing, currency: 'USD' }, {}],
    ['fractional net', { ...outgoing, netAmountMinor: '1.2' }, {}],
  ] as const)('rejects the entire mixed page for %s', async (_reason, row, query) => {
    const { impl } = answering({ items: [outgoing, row], nextCursor: null, hasMore: false });
    const result = await withFetch(impl, () => fetchTransactions(reader, query));
    expect(result).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
  });

  it.each([
    ['foreign', [outgoing], foreign.id, true],
    ['non-final', [outgoing, incoming], outgoing.id, true],
    ['empty page', [], outgoing.id, true],
    ['last page', [outgoing], outgoing.id, false],
    ['missing', [outgoing], null, true],
  ] as const)(
    'rejects an inconsistent cursor (%s)',
    async (_reason, items, nextCursor, hasMore) => {
      const { impl } = answering({ items, nextCursor, hasMore });
      const result = await withFetch(impl, () =>
        fetchTransactions(reader, { includeIncoming: true }),
      );
      expect(result).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
    },
  );

  it.each([
    ['0', '-9223372036854775808'],
    ['9223372036854775807', '9223372036854775807'],
  ])('preserves boundary amounts as strings (gross %s, net %s)', async (gross, net) => {
    const amounts = { grossAmountMinor: gross, netAmountMinor: net };
    const { impl } = answering({
      items: [{ ...outgoing, ...amounts }],
      nextCursor: null,
      hasMore: false,
    });
    const result = await withFetch(impl, () => fetchTransactions(reader));
    expect(result).toMatchObject({ kind: 'OK', data: { items: [amounts] } });
  });

  it.each([
    ['negative gross', { grossAmountMinor: '-1' }],
    ['gross overflow', { grossAmountMinor: '9223372036854775808' }],
    ['net overflow', { netAmountMinor: '9223372036854775808' }],
    ['net underflow', { netAmountMinor: '-9223372036854775809' }],
    ['oversized gross', { grossAmountMinor: '9'.repeat(10_000) }],
    ['oversized net', { netAmountMinor: `-${'9'.repeat(10_000)}` }],
  ] as const)('rejects the whole paginated result for %s', async (_reason, amounts) => {
    const { impl } = answering({
      items: [outgoing, { ...incoming, ...amounts }],
      nextCursor: incoming.id,
      hasMore: true,
    });
    const result = await withFetch(impl, () =>
      fetchTransactions(reader, { includeIncoming: true }),
    );
    expect(result).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
  });

  it('drops the audit actor and counterparty, keeps what the row shows', async () => {
    const { impl } = answering({
      items: [
        {
          ...outgoing,
          status: 'SETTLED',
          grossAmountMinor: '1000000',
          commissionAmountMinor: '100000',
          netAmountMinor: '900000',
          sourceType: null,
          sourceReference: null,
          disputeReason: null,
          settledAt: '2026-02-02T00:00:00.000Z',
          failureReason: null,
          createdBy: 'USR_2',
          counterpartyOrganizationId: other,
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    const result = await withFetch(impl, () => fetchTransactions(reader));
    expect(result.kind).toBe('OK');
    if (result.kind !== 'OK') return;
    expect(JSON.stringify(result.data)).not.toContain('createdBy');
    expect(JSON.stringify(result.data)).not.toContain('organizationId');
    expect(JSON.stringify(result.data)).not.toContain('counterpartyOrganizationId');
    expect(JSON.stringify(result.data)).not.toContain('commissionAmountMinor');
  });

  describe('the gross amount', () => {
    const row = (gross: unknown) => ({
      ...outgoing,
      ...(gross === undefined ? {} : { grossAmountMinor: gross }),
    });
    const read = async (gross: unknown) => {
      const { impl } = answering({ items: [row(gross)], nextCursor: null, hasMore: false });
      return withFetch(impl, () => fetchTransactions(reader));
    };

    // #824 r1, F2: dropped here, every HELD read as proven escrow.
    it.each([[true], [false]])('keeps heldProven %s as the API sent it', async (heldProven) => {
      const { impl } = answering({
        items: [{ ...row('1'), heldProven }],
        nextCursor: null,
        hasMore: false,
      });
      const result = await withFetch(impl, () => fetchTransactions(reader));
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

  it.each([
    {},
    { simulated: true },
    { provider: '', simulated: true },
    { provider: 'other', simulated: true },
    { provider: 'mock', notice: 'Simulated payment provider.' },
    { provider: 'mock', simulated: false },
  ])('withholds the top-up for a malformed disclosure %j', async (disclosure) => {
    const { impl } = answering(disclosure);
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

  it('only submits amounts within the storage bound', () => {
    expect(parseTopUpForm({ amountMinor: '9223372036854775807' })).toMatchObject({ ok: true });
    expect(parseTopUpForm({ amountMinor: '9223372036854775808' })).toMatchObject({
      ok: false,
      fieldErrors: { amountMinor: 'مبلغ از حد مجاز بیشتر است' },
    });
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
