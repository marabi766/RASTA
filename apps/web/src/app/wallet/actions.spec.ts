/**
 * @jest-environment node
 */
import { signedTopUp } from '@/test/top-up-receipt';
import { CSRF_FIELD } from '@/server/csrf';
import { feedbackFor } from '@/test/release-query';
import { RELEASE_FIELD } from '@/lib/release-messages';
import { SUBMISSION_FIELD, isBoundSubmissionId, mintSubmissionId } from '@/server/submission';
import type { WebSession } from '@/server/session';

import WalletPage from './page';
import { CONFIRM_DUPLICATE_FIELD, CONFIRM_DUPLICATE_VALUE, IDLE_TOP_UP_FORM } from './form-state';
import { restoreTopUp, topUpScope } from '@/server/top-up-request';
import {
  purgeUnresolved,
  releaseUnresolved,
  useUnresolvedStore,
} from '@/server/unresolved-request';
import {
  memoryUnresolvedStore,
  UnresolvedStoreUnavailable,
} from '@/server/unresolved-request-store';
import { pageContext } from '@/server/page-context';
import { releaseFeedback } from '@/server/release-feedback';
import { claimsOf, withoutExpiry } from '@/test/minted-tokens';
import { actingAccessToken } from '@/test/session-token';

/**
 * `/wallet`'s one write path — the same order-of-checks suite as
 * `drivers/[id]/actions.spec.ts`: session, CSRF, submission id, each proven
 * to call nothing on its own, plus the double-submit/retry-reuse case.
 */

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

const currentSession = jest.fn();
const topUpWallet = jest.fn();
const mayDispatch = jest.fn();
let snapshotOverride: string | undefined;
jest.mock('@/server/top-up-request', () => {
  const actual = jest.requireActual('@/server/top-up-request');
  return {
    ...actual,
    topUpSnapshot: (...args: unknown[]) => snapshotOverride ?? actual.topUpSnapshot(...args),
  };
});
const redirect = jest.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT:${url}`);
});

jest.mock('@/server/current-session', () => ({
  currentSession: () => currentSession(),
  missingSessionReason: async () => 'NO_SESSION',
}));
jest.mock('next/navigation', () => ({ redirect: (url: string) => redirect(url) }));
// The provider gate is open here: what it refuses, against a fake gateway, is
// `app/money-actions-gate.spec.ts`.
jest.mock('@/server/money-gate', () => ({
  mayDispatch: (...args: unknown[]) => mayDispatch(...args),
}));
jest.mock('@/server/wallet', () => {
  const actual = jest.requireActual('@/server/wallet');
  return {
    ...actual,
    fetchTopUpReference: async () => undefined,
    topUpWallet: (...args: unknown[]) => topUpWallet(...args),
    fetchWallet: async () => ({ kind: 'OK', data: { id: 'WLT_1' } }),
    fetchHolds: async () => ({ kind: 'OK', data: {} }),
    fetchWalletTransactions: async () => ({
      query: {},
      transactions: { kind: 'OK', data: { items: [], nextCursor: null, hasMore: false } },
      navigation: () => ({ restarted: false }),
      paymentPostings: async () => ({}),
    }),
    fetchPaymentProvider: async () => ({ kind: 'OK', data: {} }),
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const actions = require('./actions') as typeof import('./actions');
const { submitTopUp, releaseUnresolvedTopUp } = actions;

const SESSION = {
  subject: 'user-1',
  username: 'manager',
  organizationId: 'ORG-DEH-0001',
  accessToken: actingAccessToken('ORG-DEH-0001'),
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf-token-for-this-session',
  issuedAt: 1_900_000_000,
} satisfies WebSession;

const WALLET_ID = 'WLT_1';
const CAPTURED = {
  paymentIntentId: 'PAY_00000000000000000000000001',
  transactionId: 'TXN_00000000000000000000000002',
  journalId: 'JRN_00000000000000000000000003',
  status: 'CAPTURED',
  amountMinor: '1000000',
  currency: 'IRR',
  provider: 'mock',
  simulated: true,
  balances: {
    ledgerBalanceMinor: '1000000',
    pendingBalanceMinor: '0',
    availableBalanceMinor: '1000000',
  },
} as const;
const DECLINED = {
  ...CAPTURED,
  status: 'FAILED',
  transactionId: null,
  journalId: null,
  balances: null,
  failureReason: 'PROVIDER_DECLINED',
} as const;
const WALLET_SUBJECT = { surface: 'wallet', target: WALLET_ID } as const;

function formData(
  fields: Record<string, string>,
  options: { csrf?: string | null; submission?: string | null } = {},
): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const csrf = options.csrf === undefined ? SESSION.csrfToken : options.csrf;
  if (csrf !== null) form.set(CSRF_FIELD, csrf);
  const submission =
    options.submission === undefined ? mintSubmissionId(SESSION) : options.submission;
  if (submission !== null) form.set(SUBMISSION_FIELD, submission);
  return form;
}

beforeEach(() => {
  snapshotOverride = undefined;
  useUnresolvedStore(memoryUnresolvedStore());
  mayDispatch.mockReset().mockResolvedValue(true);
  currentSession.mockResolvedValue(SESSION);
  topUpWallet.mockReset().mockResolvedValue({
    kind: 'CREATED',
    data: CAPTURED,
    correlationId: 'corr-sample',
  });
  redirect.mockClear();
});

describe('top-up gateway responses', () => {
  it('uses the economic-service v2 capture and decline vectors for the synthetic gateway', () => {
    const context = {
      bearer: 'sample-access',
      issuer: 'https://issuer.example',
      subject: 'sample-creator',
      organizationId: 'org-caller',
      walletId: 'wallet-sample',
      submissionId: 'sample-payment-key',
    };
    const payment = { paymentIntentId: 'intent-sample', amountMinor: '2500' };
    const capture = signedTopUp(
      {
        ...CAPTURED,
        ...payment,
        transactionId: 'tx',
        journalId: 'credit',
        balances: {
          ledgerBalanceMinor: '3100',
          pendingBalanceMinor: '100',
          availableBalanceMinor: '3000',
        },
      },
      context,
    );
    const decline = signedTopUp({ ...DECLINED, ...payment }, context);
    // Pinned independently by economic-service's payment-ownership.spec.ts.
    expect(capture.receiptProof).toBe(
      '3c47ff6313268ffc025aa6dda4a12cdea0f4c8ea79f4457cf2da40f8fdc1f70e',
    );
    expect(decline.receiptProof).toBe(
      '252fe890d71a21eab38e2e0dc974997aaeead462debadfde04ac9c35fd3ba28d',
    );
  });

  const { topUpWallet: post } =
    jest.requireActual<typeof import('@/server/wallet')>('@/server/wallet');

  const binding = {
    bearer: SESSION.accessToken,
    organizationId: SESSION.organizationId,
    subject: SESSION.subject,
    walletId: WALLET_ID,
  };
  function gateway(...receipts: (Record<string, unknown> | Response)[]): string[] {
    const keys: string[] = [];
    const send: typeof fetch = async (_url, init) => {
      const submissionId = new Headers(init?.headers).get('idempotency-key') ?? '';
      keys.push(submissionId);
      const receipt = receipts.shift();
      if (!receipt) throw new Error('Unexpected top-up request');
      return receipt instanceof Response
        ? receipt
        : Response.json(signedTopUp(receipt, { ...binding, submissionId }), { status: 201 });
    };
    topUpWallet.mockImplementation((...args: Parameters<typeof post>) =>
      post(args[0], args[1], args[2], args[3], send),
    );
    return keys;
  }

  it.each([
    {
      scenario: 'an explicitly unresolved 422',
      body: {
        code: 'BUSINESS_RULE_VIOLATION',
        message: 'private service message',
        details: [{ path: 'topUp', code: 'TOP_UP_UNRESOLVED', message: 'private detail' }],
      },
    },
    {
      scenario: 'a bare 422 with a validation-like message',
      body: { code: 'BUSINESS_RULE_VIOLATION', message: 'A top-up must be positive' },
    },
  ])(
    'holds $scenario across reloads and blocks another charge under a new key',
    async ({ body }) => {
      const keys = gateway(Response.json(body, { status: 422 }));
      const form = formData({ amountMinor: '۱٬۰۰۰٬۰۰۰' });
      const submissionId = form.get(SUBMISSION_FIELD);
      const saved = { submissionId, values: { amountMinor: CAPTURED.amountMinor } };
      expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form)).toEqual({
        kind: 'UNCONFIRMED',
        correlationId: expect.any(String),
        ...saved,
      });
      expect(await restoreTopUp(SESSION, WALLET_ID)).toMatchObject({ kind: 'HELD', ...saved });
      const other = formData({ amountMinor: '2000' });
      expect(other.get(SUBMISSION_FIELD)).not.toBe(submissionId);
      expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, other)).toMatchObject({
        kind: 'HELD',
        ...saved,
      });
      expect(keys).toEqual([submissionId]);
      expect(redirect).not.toHaveBeenCalled();
    },
  );

  it('keeps a proven 400 validation refusal editable with the same submission id', async () => {
    gateway(
      Response.json(
        { code: 'VALIDATION_FAILED', message: 'A top-up must be positive' },
        { status: 400 },
      ),
    );
    const form = formData({ amountMinor: CAPTURED.amountMinor });
    expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form)).toEqual({
      kind: 'INVALID',
      submissionId: form.get(SUBMISSION_FIELD),
      values: { amountMinor: CAPTURED.amountMinor },
      fieldErrors: {},
      message: 'مبلغ باید بیشتر از صفر باشد',
    });
    expect(await restoreTopUp(SESSION, WALLET_ID)).toMatchObject({ kind: 'IDLE' });
  });

  it.each([
    CAPTURED,
    DECLINED,
    ...[
      'INSUFFICIENT_FUNDS',
      'ISSUER_TIMEOUT',
      'NOT_PERMITTED',
      'PROVIDER_UNAVAILABLE',
      'UNSUPPORTED_DIRECTIVE',
      'DECLINED',
      'CAPTURE_DECLINED',
      'CAPTURE_NOT_CREDITED',
      'WALLET_BALANCE_LIMIT',
    ].map((failureReason) => ({ ...DECLINED, failureReason })),
  ])('settles fresh and replayed $status receipts $#', async (receipt) => {
    const form = formData({ amountMinor: '۱٬۰۰۰٬۰۰۰' });
    const key = form.get(SUBMISSION_FIELD);
    const keys = gateway(receipt, receipt);
    for (const attempt of [1, 2]) {
      const result = submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form);
      if (receipt.status === 'CAPTURED') {
        await expect(result).rejects.toThrow('NEXT_REDIRECT:/wallet');
        expect(redirect).toHaveBeenCalledTimes(attempt);
      } else {
        const state = await result;
        expect(state).toStrictEqual({
          kind: 'DECLINED',
          correlationId: expect.any(String),
        });
        expect(state).not.toHaveProperty('submissionId');
        expect(redirect).not.toHaveBeenCalled();
      }
      const restored = await restoreTopUp(SESSION, WALLET_ID);
      expect(restored).toStrictEqual({
        kind: 'IDLE',
        submissionId: expect.any(String),
      });
      expect(isBoundSubmissionId(restored.submissionId, SESSION)).toBe(true);
      expect(restored.submissionId).not.toBe(key);
    }
    expect(keys).toEqual([key, key]);
  });

  describe.each([CAPTURED, DECLINED])('binding a $status receipt', (receipt) => {
    it.each([
      ['missing', { receiptProof: undefined }],
      ['malformed', { receiptProof: 'legacy' }],
      ['tenant', { organizationId: 'ORG-OTHER' }],
      ['issuer', { issuer: 'https://other.example' }],
      ['subject', { subject: 'another-admin' }],
      ['bearer', { bearer: 'another-token' }],
      ['wallet', { walletId: 'WLT_2' }],
      ['submission', { submissionId: mintSubmissionId(SESSION) }],
      ['intent', { paymentIntentId: 'PAY_00000000000000000000000004' }],
      ['outcome', { status: receipt.status === 'FAILED' ? 'CAPTURED' : 'FAILED' }],
    ] as const)(
      'holds an equal-amount response with a crossed or absent %s proof',
      async (_label, change) => {
        const form = formData({ amountMinor: receipt.amountMinor });
        const submissionId = String(form.get(SUBMISSION_FIELD));
        const crossed = signedTopUp(
          { ...receipt, ...change },
          { ...binding, submissionId, ...change },
        );
        const keys = gateway({ ...receipt, receiptProof: crossed.receiptProof });
        const saved = { submissionId, values: { amountMinor: receipt.amountMinor } };
        expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form)).toEqual({
          kind: 'UNCONFIRMED',
          correlationId: expect.any(String),
          ...saved,
        });
        const held = { kind: 'HELD', ...saved };
        expect(await restoreTopUp(SESSION, WALLET_ID)).toMatchObject(held);
        const other = formData({ amountMinor: receipt.amountMinor });
        expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, other)).toMatchObject(held);
        expect(keys).toEqual([submissionId]);
        expect(redirect).not.toHaveBeenCalled();
      },
    );
  });

  it('holds a replay even for a one-rial mismatch beyond safe integer precision', async () => {
    const amountMinor = '9007199254740992';
    const keys = gateway(
      { ...DECLINED, amountMinor },
      { ...CAPTURED, amountMinor: '9007199254740993' },
    );
    const form = formData({ amountMinor });
    const submissionId = form.get(SUBMISSION_FIELD);
    expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form)).toMatchObject({
      kind: 'DECLINED',
    });
    expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form)).toMatchObject({
      kind: 'UNCONFIRMED',
      submissionId,
      values: { amountMinor },
    });
    expect(await restoreTopUp(SESSION, WALLET_ID)).toMatchObject({ kind: 'HELD', submissionId });
    expect(keys).toEqual([submissionId, submissionId]);
    expect(redirect).not.toHaveBeenCalled();
  });

  it('keeps the form locked if the store cannot clear a verified decline', async () => {
    const store = memoryUnresolvedStore();
    useUnresolvedStore(store);
    jest.spyOn(store, 'settle').mockRejectedValueOnce(new UnresolvedStoreUnavailable());
    const keys = gateway(DECLINED);
    const form = formData({ amountMinor: CAPTURED.amountMinor });
    const submissionId = form.get(SUBMISSION_FIELD);
    const saved = { submissionId, values: { amountMinor: CAPTURED.amountMinor } };
    expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form)).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: expect.any(String),
      ...saved,
    });
    expect(await restoreTopUp(SESSION, WALLET_ID)).toMatchObject({ kind: 'HELD', ...saved });
    const other = formData({ amountMinor: '2000' });
    expect(other.get(SUBMISSION_FIELD)).not.toBe(submissionId);
    expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, other)).toMatchObject({
      kind: 'HELD',
      ...saved,
    });
    expect(keys).toEqual([submissionId]);
    expect(redirect).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown status', { ...CAPTURED, status: 'APPROVED' }],
    ['wrong currency', { ...CAPTURED, currency: 'USD' }],
    ['wrong amount', { ...CAPTURED, amountMinor: '1000001' }],
    ['noncanonical amount', { ...CAPTURED, amountMinor: '01000000' }],
    ['wrong provider', { ...CAPTURED, provider: 'other' }],
    ['real payment', { ...CAPTURED, simulated: false }],
    ['invalid payment ID', { ...CAPTURED, paymentIntentId: 'PAY_bad' }],
    ['invalid transaction ID', { ...CAPTURED, transactionId: CAPTURED.journalId }],
    ['missing journal', { ...CAPTURED, journalId: undefined }],
    ['invalid journal ID', { ...CAPTURED, journalId: 'JRN_bad' }],
    ['capture with failure', { ...CAPTURED, failureReason: 'private' }],
    [
      'inconsistent balances',
      { ...CAPTURED, balances: { ...CAPTURED.balances, pendingBalanceMinor: '1' } },
    ],
    ['decline with transaction', { ...DECLINED, transactionId: CAPTURED.transactionId }],
    ['decline with journal', { ...DECLINED, journalId: CAPTURED.journalId }],
    ['decline with balances', { ...DECLINED, balances: CAPTURED.balances }],
    ['decline missing balances', { ...DECLINED, balances: undefined }],
    ['unknown refund', { ...DECLINED, failureReason: 'CAPTURED_REFUND_UNKNOWN' }],
    ['pending credit', { ...DECLINED, failureReason: 'CAPTURED_NOT_CREDITED' }],
    ['null reason', { ...DECLINED, failureReason: null }],
    ['missing reason', { ...DECLINED, failureReason: undefined }],
    ['private reason', { ...DECLINED, failureReason: 'private-provider-detail' }],
    ['padded reason', { ...DECLINED, failureReason: ' PROVIDER_DECLINED ' }],
    ['foreign decline', { ...DECLINED, organizationId: 'ORG_OTHER' }],
    ['foreign capture', { ...CAPTURED, organizationId: 'ORG_OTHER' }],
    ['wrong declined wallet', { ...DECLINED, walletId: 'WLT_OTHER' }],
    ['wrong captured wallet', { ...CAPTURED, walletId: 'WLT_OTHER' }],
    ['wrong decline key', { ...DECLINED, idempotencyKey: 'other-key' }],
    ['wrong capture key', { ...CAPTURED, idempotencyKey: 'other-key' }],
    ['null tenant', { ...DECLINED, organizationId: null }],
    ['conflicting tenant alias', { ...DECLINED, tenantId: 'ORG_OTHER' }],
    ['conflicting key alias', { ...CAPTURED, submissionId: 'other-key' }],
    ['decline without intent', { ...DECLINED, paymentIntentId: null }],
    ['decline for another amount', { ...DECLINED, amountMinor: '1000001' }],
    ['decline in another currency', { ...DECLINED, currency: 'USD' }],
    ['decline from another provider', { ...DECLINED, provider: 'other' }],
    ['real decline', { ...DECLINED, simulated: false }],
  ] as const)('keeps %s unresolved and blocks a second send', async (_label, receipt) => {
    const keys = gateway(receipt);
    const form = formData({ amountMinor: '۱٬۰۰۰٬۰۰۰' });
    const submissionId = form.get(SUBMISSION_FIELD);
    const saved = { submissionId, values: { amountMinor: CAPTURED.amountMinor } };
    expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form)).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: expect.any(String),
      ...saved,
    });
    const held = { kind: 'HELD', ...saved };
    expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form)).toMatchObject(held);
    expect(await restoreTopUp(SESSION, WALLET_ID)).toMatchObject(held);
    const other = formData({ amountMinor: '2000' });
    expect(other.get(SUBMISSION_FIELD)).not.toBe(submissionId);
    expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, other)).toMatchObject(held);
    expect(keys).toEqual([submissionId]);
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe('topping up — the full order of checks', () => {
  it('refuses a post with no session, and calls nothing', async () => {
    currentSession.mockResolvedValue(null);
    const state = await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({}));
    expect(state).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
    expect(topUpWallet).not.toHaveBeenCalled();
  });

  it('refuses a post with no CSRF token, and calls nothing', async () => {
    const state = await submitTopUp(
      WALLET_ID,
      IDLE_TOP_UP_FORM,
      formData({ amountMinor: '1000000' }, { csrf: null }),
    );
    expect(state).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
    expect(topUpWallet).not.toHaveBeenCalled();
  });

  it('refuses a submission id this server did not mint, and calls nothing', async () => {
    const state = await submitTopUp(
      WALLET_ID,
      IDLE_TOP_UP_FORM,
      formData({ amountMinor: '1000000' }, { submission: 'chosen-by-the-client' }),
    );
    expect(state).toEqual({ kind: 'REFUSED', reason: 'SUBMISSION' });
    expect(topUpWallet).not.toHaveBeenCalled();
  });

  it('refuses every id that is not one this server minted for this session, and calls nothing', async () => {
    const notMinted = [
      // Right prefix, right length, right alphabet — and nobody's MAC: what a
      // shape check alone waves through.
      `sub_${'A'.repeat(38)}`,
      `sub_${'Zz9_-'.repeat(8)}ab`,
      // The original, unbound format.
      `sub_${'B'.repeat(20)}`,
      // Somebody else's, and one from an earlier login.
      mintSubmissionId({ ...SESSION, subject: 'someone-else' }),
      mintSubmissionId({ ...SESSION, csrfToken: 'the-token-before-re-login' }),
    ];
    for (const submission of notMinted) {
      expect(
        await submitTopUp(
          WALLET_ID,
          IDLE_TOP_UP_FORM,
          formData({ amountMinor: '1000000' }, { submission }),
        ),
      ).toEqual({ kind: 'REFUSED', reason: 'SUBMISSION' });
    }
    expect(topUpWallet).not.toHaveBeenCalled();
  });

  it('checks CSRF before the submission id', async () => {
    const state = await submitTopUp(
      WALLET_ID,
      IDLE_TOP_UP_FORM,
      formData({ amountMinor: '1000000' }, { csrf: 'wrong', submission: 'also-wrong' }),
    );
    expect(state).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
  });

  it('does not call the service for a blank amount', async () => {
    const state = await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '' }));
    expect(state).toMatchObject({ kind: 'INVALID' });
    expect(topUpWallet).not.toHaveBeenCalled();
  });

  it('sends the bound wallet id and the parsed minor-unit amount, not one read from a hidden field', async () => {
    await expect(
      submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1,000,000' })),
    ).rejects.toThrow(/NEXT_REDIRECT/);
    expect(topUpWallet).toHaveBeenCalledWith(
      SESSION,
      WALLET_ID,
      { amountMinor: '1000000' },
      expect.any(String),
    );
  });

  it('redirects to /wallet — with no flag the page never read — after a successful top-up', async () => {
    await expect(
      submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000000' })),
    ).rejects.toThrow(/NEXT_REDIRECT/);
    expect(redirect).toHaveBeenCalledWith('/wallet');
  });

  it('sends one submission twice under one reference — the double-submit case', async () => {
    const submission = mintSubmissionId(SESSION);
    const form = () => formData({ amountMinor: '1000000' }, { submission });

    await expect(submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form())).rejects.toThrow(/NEXT_REDIRECT/);
    await expect(submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form())).rejects.toThrow(/NEXT_REDIRECT/);

    const ids = topUpWallet.mock.calls.map((args) => args[3]);
    expect(ids).toEqual([submission, submission]);
  });

  it('keeps the first correlation, key and amount on an unconfirmed retry without resending (FU-173/FU-190)', async () => {
    // The first answer was lost. Reconciliation-only policy withholds the retry;
    // #880's boundary keeps its first correlation, held key and held values.
    topUpWallet.mockReset();
    topUpWallet
      .mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'corr-first' })
      .mockResolvedValueOnce({
        kind: 'UNAVAILABLE',
        status: 429,
        code: 'RATE_LIMIT_EXCEEDED',
        correlationId: 'corr-retry',
      });
    const form = formData({ amountMinor: '1000000' });
    const first = await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form);
    expect(first).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: 'corr-first',
      submissionId: form.get(SUBMISSION_FIELD),
      values: { amountMinor: '1000000' },
    });
    expect(await submitTopUp(WALLET_ID, first, form)).toEqual(first);
    expect(topUpWallet).toHaveBeenCalledTimes(1);
  });

  it('returns the service refusal as a banner', async () => {
    topUpWallet.mockResolvedValue({
      kind: 'INVALID',
      fieldErrors: {},
      message: 'مبلغ باید بیشتر از صفر باشد',
      correlationId: 'corr-sample',
    });
    const state = await submitTopUp(
      WALLET_ID,
      IDLE_TOP_UP_FORM,
      formData({ amountMinor: '1000000' }),
    );
    expect(state).toMatchObject({ kind: 'INVALID', message: 'مبلغ باید بیشتر از صفر باشد' });
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe('FU-190: the server holds an ambiguous top-up across reloads', () => {
  it.each(['UNKNOWN_OUTCOME', 'IN_PROGRESS', 'UNAVAILABLE'])(
    'restores key, amount and held state after %s, even with forged IDLE and edited values',
    async (kind) => {
      topUpWallet.mockResolvedValue({ kind, status: 503, correlationId: 'LOST' });
      const submission = mintSubmissionId(SESSION);
      await submitTopUp(
        WALLET_ID,
        IDLE_TOP_UP_FORM,
        formData({ amountMinor: '1,000' }, { submission }),
      );
      const reloaded = await restoreTopUp(SESSION, WALLET_ID);
      expect(reloaded).toEqual({
        kind: 'HELD',
        releaseToken: expect.any(String),
        submissionId: submission,
        values: { amountMinor: '1000' },
      });
      // Each answer carries a token minted on its own call (`exp` moves with the clock).
      expect(
        withoutExpiry(
          await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '2000' })),
        ),
      ).toEqual(withoutExpiry(reloaded));
      expect(
        withoutExpiry(
          await submitTopUp(
            WALLET_ID,
            IDLE_TOP_UP_FORM,
            formData({ amountMinor: '2000' }, { submission }),
          ),
        ),
      ).toEqual(withoutExpiry(reloaded));
      expect(topUpWallet).toHaveBeenCalledTimes(1);
    },
  );

  it('the actual page reload passes the held key, amount and state to the form', async () => {
    topUpWallet.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'LOST' });
    await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' }));
    const page = await WalletPage({ searchParams: Promise.resolve({}) });
    expect(withoutExpiry(page.props.children.props.topUpState)).toEqual(
      withoutExpiry(await restoreTopUp(SESSION, WALLET_ID)),
    );
    expect(page.props.children.props.submissionId).toBe(
      page.props.children.props.topUpState.submissionId,
    );
  });

  it.each([
    ['1000', '2000'],
    ['2000', '1000'],
    ['1000', '1000'],
  ])(
    'reserves atomically for both orders and identical keys/bodies: %s / %s',
    async (firstAmount, secondAmount) => {
      let gates = 0;
      let open!: () => void;
      const ready = new Promise<boolean>((resolve) => {
        open = () => resolve(true);
      });
      mayDispatch.mockImplementation(() => {
        if (++gates === 2) open();
        return ready;
      });
      topUpWallet.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'LOST' });
      const submission = mintSubmissionId(SESSION);
      const answers = await Promise.all([
        submitTopUp(
          WALLET_ID,
          IDLE_TOP_UP_FORM,
          formData({ amountMinor: firstAmount }, { submission }),
        ),
        submitTopUp(
          WALLET_ID,
          IDLE_TOP_UP_FORM,
          formData({ amountMinor: secondAmount }, { submission }),
        ),
      ]);
      expect(gates).toBe(2);
      expect(topUpWallet).toHaveBeenCalledTimes(1);
      expect(answers.map(({ kind }) => kind).sort()).toEqual(['HELD', 'UNCONFIRMED']);
    },
  );

  it('holds a second tab while the first dispatch is still running', async () => {
    let finish!: (result: unknown) => void;
    let began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    topUpWallet.mockImplementationOnce(() => {
      began();
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const first = submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' }));
    // Wait until the real atomic reservation has completed and the send has begun.
    await started;
    const held = await restoreTopUp(SESSION, WALLET_ID);
    expect(held.kind).toBe('HELD');
    expect(
      withoutExpiry(
        await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '3000' })),
      ),
    ).toEqual(withoutExpiry(held));
    expect(topUpWallet).toHaveBeenCalledTimes(1);
    finish({ kind: 'UNKNOWN_OUTCOME', correlationId: 'LOST' });
    await first;
    expect(withoutExpiry(await restoreTopUp(SESSION, WALLET_ID))).toEqual(withoutExpiry(held));
  });

  it('FU-256: a restore re-mints the release token, and two restores a second apart name the same hold', async () => {
    topUpWallet.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'LOST' });
    await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' }));
    const edge = Math.floor(Date.now() / 1000) * 1000 + 999;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(edge);
    const first = await restoreTopUp(SESSION, WALLET_ID);
    clock.mockReturnValue(edge + 2);
    const second = await restoreTopUp(SESSION, WALLET_ID);
    if (first.kind !== 'HELD' || second.kind !== 'HELD') throw new Error('missing hold');
    // The two answers straddle a second boundary: the tokens differ, only in their lifetime.
    expect(second.releaseToken).not.toBe(first.releaseToken);
    const { exp: firstExp, ...firstNames } = claimsOf(first.releaseToken) ?? {};
    const { exp: secondExp, ...secondNames } = claimsOf(second.releaseToken) ?? {};
    expect(secondExp).toBe((firstExp as number) + 1);
    expect(secondNames).toEqual(firstNames);
    expect(Object.keys(firstNames).sort()).toEqual(['id', 'scope']);
    expect(withoutExpiry(second)).toEqual(withoutExpiry(first));
    // Either token releases the same record.
    clock.mockRestore();
    expect(await releaseUnresolved(SESSION, topUpScope(WALLET_ID), first.releaseToken)).toBe(
      'RELEASED',
    );
  });

  it('keeps the hold after an unexpected exception and isolates organization and person', async () => {
    topUpWallet.mockRejectedValueOnce(new Error('lost response'));
    await expect(
      submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' })),
    ).rejects.toThrow('lost response');
    expect((await restoreTopUp(SESSION, WALLET_ID)).kind).toBe('HELD');
    for (const other of [
      { ...SESSION, subject: 'other' },
      { ...SESSION, organizationId: 'ORG_OTHER', accessToken: actingAccessToken('ORG_OTHER') },
    ])
      expect((await restoreTopUp(other, WALLET_ID)).kind).toBe('IDLE');
    expect((await restoreTopUp(SESSION, 'WLT_OTHER')).kind).toBe('IDLE');
  });

  it('keeps the original amount past an aged lease and two days, without replaying the key', async () => {
    let now = Date.now();
    useUnresolvedStore(memoryUnresolvedStore(() => now));
    topUpWallet.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'LOST' });
    const form = formData({ amountMinor: '1000' });
    await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form);
    now += 2 * 24 * 60 * 60 * 1000;
    expect(await restoreTopUp(SESSION, WALLET_ID)).toMatchObject({
      kind: 'HELD',
      values: { amountMinor: '1000' },
    });
    expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, form)).toMatchObject({ kind: 'HELD' });
    expect(topUpWallet).toHaveBeenCalledTimes(1);
  });

  // prettier-ignore
  it.each(['SNAPSHOT_UNREADABLE', 'CORRUPT_RECORD'] as const)('refuses %s and an unavailable reservation without sending', async (reason) => {
    const store = memoryUnresolvedStore();
    useUnresolvedStore(store);
    topUpWallet.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'LOST' });
    await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' }));
    for (const [key, raw] of store.records)
      store.records.set(
        key,
        JSON.stringify({
          ...JSON.parse(raw),
          ...(reason === 'CORRUPT_RECORD' ? { state: 'BROKEN' } : { ref: 'corrupt' }),
        }),
      );
    expect(await restoreTopUp(SESSION, WALLET_ID)).toEqual({
      kind: 'NOT_CHECKED',
      reason,
      submissionId: '',
      ...(reason === 'SNAPSHOT_UNREADABLE' ? { releaseToken: expect.any(String) } : {}),
    });
    expect(
      await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '2000' })),
    ).toMatchObject({ kind: 'NOT_CHECKED' });
    expect(topUpWallet).toHaveBeenCalledTimes(1);
    useUnresolvedStore(memoryUnresolvedStore());
    const unavailable = memoryUnresolvedStore();
    jest.spyOn(unavailable, 'reserve').mockRejectedValue(new UnresolvedStoreUnavailable());
    useUnresolvedStore(unavailable);
    topUpWallet.mockClear();
    expect(
      await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' })),
    ).toMatchObject({ kind: 'NOT_CHECKED' });
    expect(topUpWallet).not.toHaveBeenCalled();
  });

  it('fails closed when the shared store cannot be read, without dispatching', async () => {
    const store = memoryUnresolvedStore();
    jest.spyOn(store, 'read').mockRejectedValue(new UnresolvedStoreUnavailable());
    useUnresolvedStore(store);
    expect(await restoreTopUp(SESSION, WALLET_ID)).toEqual({
      kind: 'NOT_CHECKED',
      reason: 'STORE_UNAVAILABLE',
      submissionId: '',
    });
    expect(
      await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' })),
    ).toMatchObject({ kind: 'NOT_CHECKED' });
    expect(topUpWallet).not.toHaveBeenCalled();
  });
});

// prettier-ignore
describe('F1: explicit reconciliation for every held top-up', () => {
  it.each(['UNRESOLVED', 'AGED', 'LOST_CONFIRMATION', 'CORRUPT'])(
    'offers and releases %s only after duplicate-risk confirmation', async (cause) => {
      let now = Date.now();
      const store = memoryUnresolvedStore(() => now);
      useUnresolvedStore(store);
      if (cause === 'LOST_CONFIRMATION' || cause === 'AGED')
        jest.spyOn(store, 'settle').mockRejectedValueOnce(new UnresolvedStoreUnavailable());
      topUpWallet.mockResolvedValue({
        kind: cause === 'LOST_CONFIRMATION' ? 'CREATED' : 'UNKNOWN_OUTCOME', correlationId: 'LOST',
        data: { ...CAPTURED, amountMinor: '1000' },
      });
      await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' })).catch((error) => {
        if (!String(error).includes('NEXT_REDIRECT')) throw error;
      });
      if (cause === 'AGED' || cause === 'LOST_CONFIRMATION') now += 3600000;
      if (cause === 'CORRUPT') for (const [key, raw] of store.records)
        store.records.set(key, JSON.stringify({ ...JSON.parse(raw), ref: 'unopenable' }));
      const session = cause === 'FORMER' ? {
        ...SESSION, organizationId: 'ORG_OTHER', accessToken: actingAccessToken('ORG_OTHER'),
        formerOrganizationId: SESSION.organizationId,
      } : SESSION;
      currentSession.mockResolvedValue(session);
      const held = await restoreTopUp(session, WALLET_ID);
      expect(held.kind).toBe(cause === 'FORMER' || cause === 'CORRUPT' ? 'NOT_CHECKED' : 'HELD');
      if (held.kind !== 'HELD' && held.kind !== 'NOT_CHECKED') throw new Error('missing hold');
      expect(held.releaseToken).toEqual(expect.any(String));
      const form = formData({ [RELEASE_FIELD]: held.releaseToken! });
      const release = () => expect(releaseUnresolvedTopUp(WALLET_ID, form)).rejects.toThrow('NEXT_REDIRECT:/wallet');
      await release();
      expect((await restoreTopUp(session, WALLET_ID)).kind).toBe(held.kind);
      form.set(CONFIRM_DUPLICATE_FIELD, CONFIRM_DUPLICATE_VALUE);
      await expect(releaseUnresolvedTopUp('WLT_OTHER', form)).rejects.toThrow('NEXT_REDIRECT:/wallet');
      await release();
      if (cause === 'AGED' || cause === 'LOST_CONFIRMATION') {
        expect((await restoreTopUp(session, WALLET_ID)).kind).toBe('HELD');
        await release();
      }
      expect((await restoreTopUp(session, WALLET_ID)).kind).toBe('IDLE');
    },
  );
});

describe('FU-209 person/org/wallet holds', () => {
  it.each(['re-login', 'second-device', 'logout'])(
    'survives %s; isolates person, org and wallet',
    async (event) => {
      topUpWallet.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'lost' });
      await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' }));
      if (event === 'logout') expect(await purgeUnresolved(SESSION)).toBe(true);
      const original = await restoreTopUp(SESSION, WALLET_ID);
      expect(original.kind).toBe('HELD');
      for (const csrfToken of [event === 'logout' ? SESSION.csrfToken : event]) {
        const next = { ...SESSION, csrfToken };
        currentSession.mockResolvedValue(next);
        const held = await restoreTopUp(next, WALLET_ID);
        expect(held).toMatchObject({ ...original, releaseToken: expect.any(String) });
        const data = formData(
          { amountMinor: '2000' },
          { csrf: csrfToken, submission: mintSubmissionId(next) },
        );
        expect(await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, data)).toMatchObject({
          kind: 'HELD',
        });
        expect(await purgeUnresolved(next)).toBe(true);
        expect((await restoreTopUp(next, WALLET_ID)).kind).toBe('HELD');
      }
      if (!('releaseToken' in original)) throw new Error('missing hold');
      for (const other of [
        { ...SESSION, subject: 'other-person' },
        {
          ...SESSION,
          organizationId: 'OTHER',
          accessToken: actingAccessToken('OTHER'),
          formerOrganizationId: SESSION.organizationId,
        },
      ]) {
        expect((await restoreTopUp(other, WALLET_ID)).kind).toBe('IDLE');
        expect(await releaseUnresolved(other, topUpScope(WALLET_ID), original.releaseToken)).toBe(
          'STALE',
        );
      }
      expect((await restoreTopUp(SESSION, 'OTHER_WALLET')).kind).toBe('IDLE');
      expect((await restoreTopUp(SESSION, WALLET_ID)).kind).toBe('HELD');
      expect(topUpWallet).toHaveBeenCalledTimes(1);
      const next = { ...SESSION, csrfToken: 'fresh-login' };
      const held = await restoreTopUp(next, WALLET_ID);
      if (!('releaseToken' in held)) throw new Error('missing hold');
      expect(await releaseUnresolved(next, topUpScope(WALLET_ID), original.releaseToken)).toBe(
        'STALE',
      );
      expect(await releaseUnresolved(next, topUpScope(WALLET_ID), held.releaseToken)).toBe(
        'RELEASED',
      );
    },
  );
});

describe('FU-217 release feedback', () => {
  it.each(['IN_PROGRESS', 'STALE', 'UNAVAILABLE', 'RELEASED', 'GONE'] as const)(
    'redirects with %s',
    async (outcome) => {
      const store = memoryUnresolvedStore();
      useUnresolvedStore(store);
      topUpWallet.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'lost' });
      await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' }));
      const held = await restoreTopUp(SESSION, WALLET_ID);
      if (!('releaseToken' in held)) throw new Error('missing hold');
      if (outcome === 'UNAVAILABLE')
        jest.spyOn(store, 'release').mockRejectedValue(new UnresolvedStoreUnavailable());
      else jest.spyOn(store, 'release').mockResolvedValue(outcome);
      await expect(
        releaseUnresolvedTopUp(
          WALLET_ID,
          formData({
            release: held.releaseToken!,
            confirmDuplicate: 'yes',
          }),
        ),
      ).rejects.toThrow('NEXT_REDIRECT:/wallet');
      const url = new URL(redirect.mock.calls.at(-1)![0], 'http://localhost');
      expect(feedbackFor(SESSION, WALLET_SUBJECT, url.searchParams.get('release'), true)).toBe(
        outcome,
      );
    },
  );
});

describe('FU-222 wallet release refusals before the store', () => {
  it.each([
    ['CSRF_REFUSED', { [CSRF_FIELD]: 'wrong', confirmDuplicate: 'yes' }],
    ['CONSENT_MISSING', {}],
  ] as const)('says %s and asks the store nothing', async (outcome, extra) => {
    const store = memoryUnresolvedStore();
    useUnresolvedStore(store);
    const spy = jest.spyOn(store, 'release');
    const form = formData({ release: 'token' });
    for (const [key, value] of Object.entries(extra)) form.set(key, value);
    await expect(releaseUnresolvedTopUp(WALLET_ID, form)).rejects.toThrow('NEXT_REDIRECT:/wallet');
    const url = new URL(redirect.mock.calls.at(-1)![0], 'http://localhost');
    expect(feedbackFor(SESSION, WALLET_SUBJECT, url.searchParams.get('release'), true)).toBe(
      outcome,
    );
    expect(spy).not.toHaveBeenCalled();
  });
  // FU-254 L1: the wallet id is a bound action argument (client-controlled). A crafted one must not
  // mint a token another surface accepts — the old subject strings were '/assets' and '/drivers'.
  it.each(['/assets', '/drivers', 'asset-registration', 'driver-creation', 'wallet', ''])(
    'a crafted wallet id %j yields feedback only for that wallet, on no other surface',
    async (crafted) => {
      const form = formData({ release: 'token', confirmDuplicate: 'yes' });
      form.set(CSRF_FIELD, 'wrong');
      await expect(releaseUnresolvedTopUp(crafted, form)).rejects.toThrow('NEXT_REDIRECT:/wallet');
      const token = new URL(redirect.mock.calls.at(-1)![0], 'http://localhost').searchParams.get(
        'release',
      );
      expect(feedbackFor(SESSION, { surface: 'wallet', target: crafted }, token, true)).toBe(
        'CSRF_REFUSED',
      );
      for (const surface of [
        'asset-registration',
        'driver-creation',
        'project-creation',
        'demand-submission',
        'supplier-write',
        'supplier-record',
      ] as const) {
        expect(feedbackFor(SESSION, { surface }, token, true)).toBeUndefined();
        expect(feedbackFor(SESSION, { surface, target: crafted }, token, true)).toBeUndefined();
      }
      expect(feedbackFor(SESSION, { surface: 'wallet' }, token, true)).toBeUndefined();
      expect(feedbackFor(SESSION, WALLET_SUBJECT, token, true)).toBeUndefined();
    },
  );
  it('shows an answer it does not know as not done', async () => {
    const store = memoryUnresolvedStore();
    useUnresolvedStore(store);
    jest.spyOn(store, 'release').mockResolvedValue('SOMETHING_NEW' as never);
    topUpWallet.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'lost' });
    await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' }));
    const held = await restoreTopUp(SESSION, WALLET_ID);
    if (!('releaseToken' in held)) throw new Error('missing hold');
    await expect(
      releaseUnresolvedTopUp(
        WALLET_ID,
        formData({ release: held.releaseToken!, confirmDuplicate: 'yes' }),
      ),
    ).rejects.toThrow('NEXT_REDIRECT:/wallet');
    const url = new URL(redirect.mock.calls.at(-1)![0], 'http://localhost');
    expect(feedbackFor(SESSION, WALLET_SUBJECT, url.searchParams.get('release'), true)).toBe(
      'NOT_DONE',
    );
  });
});

describe('FU-210 top-up pre-dispatch refusals', () => {
  it.each(['CAPACITY', 'SNAPSHOT_TOO_LARGE'] as const)('%s sends nothing', async (reason) => {
    const store = memoryUnresolvedStore();
    useUnresolvedStore(store);
    if (reason === 'CAPACITY') jest.spyOn(store, 'reserve').mockResolvedValue({ kind: 'CAPACITY' });
    else snapshotOverride = 'x'.repeat(801);
    expect(
      await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' })),
    ).toMatchObject({ kind: 'NOT_CHECKED', reason });
    expect(topUpWallet).not.toHaveBeenCalled();
  });
});

describe('F4 server-derived wallet release feedback', () => {
  const page = async (release: string) =>
    WalletPage({ searchParams: Promise.resolve({ ctx: pageContext(SESSION), release }) });
  it('ignores an unsigned RELEASED query even with the organization context', async () => {
    expect((await page('RELEASED')).props.children.props.releaseOutcome).toBeUndefined();
  });
  it('accepts a signed outcome only for this login, organization, wallet and TTL', async () => {
    const token = releaseFeedback(SESSION, WALLET_SUBJECT, 'RELEASED');
    expect((await page(token)).props.children.props.releaseOutcome).toBe('RELEASED');
    for (const other of [
      { ...SESSION, csrfToken: 'other' },
      { ...SESSION, subject: 'other' },
      { ...SESSION, organizationId: 'other', accessToken: actingAccessToken('other') },
    ]) {
      expect(feedbackFor(other, WALLET_SUBJECT, token, true)).toBeUndefined();
    }
    expect(
      feedbackFor(SESSION, { surface: 'wallet', target: 'WLT_OTHER' }, token, true),
    ).toBeUndefined();
    expect(feedbackFor(SESSION, WALLET_SUBJECT, token + 'x', true)).toBeUndefined();
    const time = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      expect(feedbackFor(SESSION, WALLET_SUBJECT, token, true)).toBeUndefined();
    } finally {
      time.mockRestore();
    }
  });
  it('suppresses a signed success when a newer hold exists or the store is unavailable', async () => {
    const token = releaseFeedback(SESSION, WALLET_SUBJECT, 'RELEASED');
    topUpWallet.mockResolvedValue({ kind: 'UNKNOWN_OUTCOME', correlationId: 'lost' });
    await submitTopUp(WALLET_ID, IDLE_TOP_UP_FORM, formData({ amountMinor: '1000' }));
    expect((await page(token)).props.children.props.releaseOutcome).toBeUndefined();
    const store = memoryUnresolvedStore();
    jest.spyOn(store, 'read').mockRejectedValue(new UnresolvedStoreUnavailable());
    useUnresolvedStore(store);
    expect((await page(token)).props.children.props.releaseOutcome).toBeUndefined();
  });
});
