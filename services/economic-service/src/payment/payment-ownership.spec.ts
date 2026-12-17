import { platformId, refundJournal, topUpJournal } from '../../test/payment-journal.fixture';
import { RastaError, createSystemContext, runWithContext } from '@rasta/nest-common';
import type { EconomicEnv } from '../config/env';
import type { LedgerService } from '../ledger/ledger.service';
import type { PrismaService } from '../prisma/prisma.service';
import { hashRequestBody, IdempotencyStore } from '../shared/idempotency';
import { WalletController } from '../wallet/wallet.controller';
import { WalletRepository } from '../wallet/wallet.repository';
import { WalletService } from '../wallet/wallet.service';
import { MockPaymentProvider } from './mock.provider';
import type { PaymentReconciliationRepository } from './payment-reconciliation.repository';
import { PaymentController } from './payment.controller';
import { PaymentService } from './payment.service';

const organizationId = 'org-caller';
const issuer = 'https://issuer.example';
const subject = 'sample-creator';
const foreign = { organizationId: 'org-other' };
const key = 'sample-payment-key';
const routes = ['topUp', 'refund'] as const;
const keyStates = ['fresh', 'conflicting', 'retained'] as const;

// Keep the actual ownership checks and the store's execution/replay dispatch.
// Only the target rows and the outcome of claiming the key are scripted.
function fixture(route: (typeof routes)[number], state: (typeof keyStates)[number]) {
  const wallet = { findUnique: jest.fn() };
  const paymentIntent = { findUnique: jest.fn() };
  const transaction = { findFirst: jest.fn() };
  const journal = { findMany: jest.fn() };
  const prisma = {
    client: { wallet, paymentIntent, transaction, journal },
  } as unknown as PrismaService;
  const ledger = {} as LedgerService;
  const env = { ECONOMIC_PLATFORM_ORGANIZATION_ID: platformId } as EconomicEnv;
  const repository = new WalletRepository(prisma);
  const wallets = new WalletService(repository, ledger, prisma, env);
  const payments = new PaymentService(
    prisma,
    ledger,
    wallets,
    repository,
    new MockPaymentProvider(),
    {} as PaymentReconciliationRepository,
    env,
  );
  const store = new IdempotencyStore(prisma, env);
  const run = jest.spyOn(store, 'run');
  const claim = jest.spyOn(store, 'claim');
  const release = jest.spyOn(store, 'release').mockResolvedValue(undefined);
  if (state === 'fresh') {
    claim.mockResolvedValue({ kind: 'PROCEED', token: 'sample-claim' });
  } else if (state === 'conflicting') {
    claim.mockRejectedValue(RastaError.idempotencyKeyReused());
  } else {
    claim.mockResolvedValue({ kind: 'REPLAY', status: route === 'topUp' ? 201 : 200, body: {} });
  }

  const context = createSystemContext({
    correlationId: 'sample-payment-ownership',
    authType: 'USER',
    roles: ['SYSTEM_ADMIN'],
    userId: 'user-sample',
    issuer,
    subject,
    organizationId,
    organizationIds: [organizationId],
  });
  const id = route === 'topUp' ? 'wallet-sample' : 'intent-sample';
  const read = route === 'topUp' ? wallet.findUnique : paymentIntent.findUnique;
  const request = (): Promise<unknown> =>
    runWithContext(context, async () => {
      if (route === 'topUp') {
        const { receiptProof, ...view } = await new WalletController(
          wallets,
          payments,
          store,
        ).topUp(id, key, { amountMinor: '2500' }, 'Bearer test-credential');
        expect(receiptProof).toMatch(/^[A-Za-z0-9_-]{43}$/);
        return view;
      }
      return new PaymentController(payments, store).refund(id, key, { reason: 'sample refund' });
    });
  const execute = jest.spyOn(payments, route);
  return {
    request,
    read,
    id,
    run,
    claim,
    release,
    wallet,
    paymentIntent,
    transaction,
    journal,
    execute,
  };
}

it('conceals a substituted wallet in the same organization before claiming a key', async () => {
  const { request, read, claim } = fixture('topUp', 'fresh');
  read.mockResolvedValue({ id: 'other-wallet', organizationId });
  await expect(request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(claim).not.toHaveBeenCalled();
});

describe.each(routes)('%s ownership before idempotency', (route) => {
  describe.each(keyStates)('%s key', (state) => {
    it.each([
      { target: 'foreign', row: foreign },
      { target: 'missing', row: null },
    ])('conceals a $target target without accessing the store', async ({ row }) => {
      const { request, read, id, run, claim, release } = fixture(route, state);
      read.mockResolvedValue(row && { ...row, id });

      await expect(request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(read).toHaveBeenCalledWith({ where: { id } });
      expect(run).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    });
  });

  it('still reports a conflicting key for an owned target', async () => {
    const { request, read, id, claim } = fixture(route, 'conflicting');
    read.mockResolvedValue({ id, organizationId });
    await expect(request()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it.each(['fresh', 'retained'] as const)('rechecks ownership after a %s claim', async (state) => {
    const { request, read, id, claim, release } = fixture(route, state);
    read.mockResolvedValueOnce({ id, organizationId }).mockResolvedValue({ ...foreign, id });

    await expect(request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(state === 'fresh' ? 1 : 0);
  });
});

const walletId = 'wallet-sample';
const currency = 'IRR';
const payment = {
  paymentIntentId: 'intent-sample',
  amountMinor: '2500',
  currency,
  simulated: true,
  provider: 'mock',
};
const balances = {
  ledgerBalanceMinor: '3100',
  pendingBalanceMinor: '100',
  availableBalanceMinor: '3000',
};
const refundedAt = '2026-01-02T03:04:05.000Z';
const topUp = {
  ...payment,
  status: 'CAPTURED',
  transactionId: 'tx',
  journalId: 'credit',
  balances,
};
const refund = {
  ...payment,
  reversalJournalId: 'reversal',
  refundedAt,
  balances: { ...balances, ledgerBalanceMinor: '600', availableBalanceMinor: '500' },
};
const intent = {
  id: payment.paymentIntentId,
  createdByIssuer: issuer,
  createdBySubject: subject,
  organizationId,
  walletId,
  currency,
  simulated: true,
  amountMinor: 2500n,
  provider: payment.provider,
  idempotencyKey: key,
  transactionId: topUp.transactionId,
  status: 'REFUNDED',
  refundedAt: new Date(refundedAt),
  requestHash: hashRequestBody({ walletId, amountMinor: '2500', currency, instrument: null }),
};
const leg = { organizationId, accountId: 'account', amountMinor: 2500n, currency };

const original = topUpJournal(organizationId, leg.accountId, 'tx', 'credit');
const reversal = refundJournal(
  original,
  'reversal',
  'Refund of payment intent-sample: sample refund',
);
const reversed = { ...original, reversedBy: { id: reversal.id } };

function retained(route: (typeof routes)[number]) {
  const f = fixture(route, 'retained');
  const view = route === 'topUp' ? topUp : refund;
  const endpoint =
    route === 'topUp' ? 'POST /v1/wallets/:id/top-up' : 'POST /v1/payment-intents/:id/refund';
  const success = route === 'topUp' ? 201 : 200;
  const legacy = (body: unknown, status = success): void => {
    f.claim.mockResolvedValue({ kind: 'REPLAY', status, body });
  };
  // Bind even malformed fixtures so projection and ownership checks are exercised.
  const store = (body: unknown, status = success, original = body): void => {
    const nonce = 'sample-claim';
    const digest = hashRequestBody([nonce, organizationId, endpoint, key, status, original]);
    f.claim.mockResolvedValue({
      kind: 'REPLAY',
      status,
      body,
      receipt: `${nonce}:receipt-v1:${digest}`,
    });
  };
  store(view);
  f.wallet.findUnique.mockResolvedValue({
    id: walletId,
    organizationId,
    currency,
    ledgerAccountId: leg.accountId,
  });
  const row = route === 'topUp' ? intent : { ...intent, idempotencyKey: 'original-top-up-key' };
  f.paymentIntent.findUnique.mockResolvedValue(row);
  f.transaction.findFirst.mockResolvedValue({ id: 'tx' });
  f.journal.findMany.mockResolvedValue([reversal, reversed]);
  const rejected = async (code = 'INTERNAL_ERROR'): Promise<void> => {
    await expect(f.request()).rejects.toMatchObject({ code });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
  };
  return { ...f, row, view, success, store, legacy, rejected };
}

it('checks the durable creator even when a retained top-up claim permits replay', async () => {
  const f = retained('topUp');
  f.paymentIntent.findUnique.mockResolvedValue({ ...intent, createdBySubject: 'another-creator' });
  await f.rejected('IDEMPOTENCY_KEY_REUSED');
  expect(f.transaction.findFirst).not.toHaveBeenCalled();
});

describe.each(routes)('%s retained payment', (route) => {
  it('rejects a bound receipt matching a substituted intent provider', async () => {
    const f = retained(route);
    const provider = 'other';
    f.paymentIntent.findUnique.mockResolvedValue({ ...f.row, provider });
    f.store({ ...f.view, provider });
    await f.rejected();
    expect(f.transaction.findFirst).not.toHaveBeenCalled();
    expect(f.journal.findMany).not.toHaveBeenCalled();
  });

  it('withholds unbound historical balances even if they are consistent', async () => {
    const f = retained(route);
    f.legacy(f.view);
    await f.rejected();
    f.legacy({
      ...f.view,
      balances: {
        ledgerBalanceMinor: '999999',
        pendingBalanceMinor: '0',
        availableBalanceMinor: '999999',
      },
    });
    await f.rejected();
  });

  it('rejects a shifted hold under the original receipt with an unchanged ledger', async () => {
    const f = retained(route);
    const { ledgerBalanceMinor } = f.view.balances;
    f.store(
      {
        ...f.view,
        balances: {
          ledgerBalanceMinor,
          pendingBalanceMinor: '0',
          availableBalanceMinor: ledgerBalanceMinor,
        },
      },
      f.success,
      f.view,
    );
    await f.rejected();
  });

  it('replays only public historical fields twice without repeating the mutation', async () => {
    const f = retained(route);
    f.store({
      ...f.view,
      providerReference: 'private',
      failureReason: 'private',
      balances: { ...f.view.balances, accountId: 'private' },
    });
    await expect(f.request()).resolves.toStrictEqual(f.view);
    await expect(f.request()).resolves.toStrictEqual(f.view);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.transaction.findFirst).toHaveBeenCalledWith({
      where: {
        organizationId,
        id: 'tx',
        counterpartyOrganizationId: null,
        transactionType: 'WALLET_TOP_UP',
        status: 'SETTLED',
        sourceType: 'PAYMENT_INTENT',
        sourceReference: intent.id,
        grossAmountMinor: 2500n,
        netAmountMinor: 2500n,
        commissionAmountMinor: 0n,
        currency,
      },
      select: { id: true },
    });
    expect(f.journal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId,
          transactionId: 'tx',
          journalType: { in: ['WALLET_TOP_UP', 'REVERSAL'] },
        },
        take: 3,
        select: expect.objectContaining({
          _count: { select: { entries: true } },
          entries: expect.objectContaining({
            where: { organizationId: { in: [organizationId, platformId] } },
            take: 2,
          }),
        }),
      }),
    );
    if (route === 'topUp') {
      expect(f.paymentIntent.findUnique).toHaveBeenCalledWith({
        where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: key } },
      });
    }
  });

  const [credit, debit] = reversal.entries;
  it.each([
    {
      defect: 'different clearing account',
      patch: { entries: [{ ...credit, accountId: 'another-clearing' }, debit] },
    },
    {
      defect: 'foreign credit owner',
      patch: { entries: [{ ...credit, organizationId: 'other' }, debit] },
    },
    {
      defect: 'foreign wallet account owner',
      patch: {
        entries: [credit, { ...debit, account: { ...debit.account, organizationId: 'other' } }],
      },
    },
    {
      defect: 'wrong clearing account type',
      patch: {
        entries: [{ ...credit, account: { ...credit.account, accountType: 'LIABILITY' } }, debit],
      },
    },
    {
      defect: 'wrong wallet account',
      patch: { entries: [credit, { ...debit, accountId: 'other' }] },
    },
    { defect: 'wrong currency', patch: { entries: [{ ...credit, currency: 'USD' }, debit] } },
    {
      defect: 'different amount',
      patch: { entries: reversal.entries.map((entry) => ({ ...entry, amountMinor: 1n })) },
    },
    { defect: 'two debits', patch: { entries: [{ ...credit, direction: 'DEBIT' }, debit] } },
    { defect: 'extra hidden legs', patch: { _count: { entries: 4 } } },
    { defect: 'missing credit', patch: { entries: [debit] } },
    { defect: 'foreign header', patch: { organizationId: 'other' } },
    { defect: 'different transaction', patch: { transactionId: 'other' } },
    { defect: 'unlinked reversal', patch: { id: 'other' } },
    { defect: 'wrong original', patch: { reversesId: 'other' } },
    { defect: 'reversed reversal', patch: { reversedBy: { id: 'other' } } },
    {
      defect: 'wrong payment reason',
      patch: { reversalReason: 'Refund of payment other: sample refund' },
    },
  ])('rejects a reversal with $defect', async ({ patch }) => {
    const f = retained(route);
    f.journal.findMany.mockResolvedValue([reversed, { ...reversal, ...patch }]);
    await f.rejected();
  });

  it('rejects duplicate reversals even when one matches', async () => {
    const f = retained(route);
    f.journal.findMany.mockResolvedValue([reversed, reversal, { ...reversal, id: 'other' }]);
    await f.rejected();
  });

  it.each([
    { paymentIntentId: 'unrelated' },
    { amountMinor: '2501' },
    { amountMinor: 2500 },
    { currency: 'USD' },
    { provider: 'other' },
    { simulated: false },
    { balances: null },
    { balances: { ...balances, availableBalanceMinor: '3100' } },
    { balances: { ...balances, pendingBalanceMinor: 'invalid' } },
    {
      balances: {
        ...balances,
        ledgerBalanceMinor: '9223372036854775808',
        availableBalanceMinor: '9223372036854775708',
      },
    },
  ])('rejects a substituted response %#', async (patch) => {
    const f = retained(route);
    f.store({ ...f.view, ...patch });
    await f.rejected();
  });

  it('rejects a swapped HTTP status', async () => {
    const f = retained(route);
    f.store(f.view, route === 'topUp' ? 200 : 201);
    await f.rejected();
  });

  it.each(['transaction', 'journal'] as const)('requires the matching %s', async (name) => {
    const f = retained(route);
    if (name === 'journal') f.journal.findMany.mockResolvedValue([]);
    else f[name].findFirst.mockResolvedValue(null);
    await f.rejected();
  });
});

it.each([{ transactionId: 'other' }, { journalId: 'other' }, { status: 'REFUNDED' }])(
  'rejects substituted capture evidence %#',
  async (patch) => {
    const f = retained('topUp');
    f.store({ ...topUp, ...patch });
    await f.rejected();
  },
);

it.each([
  foreign,
  { walletId: 'other' },
  { idempotencyKey: 'other' },
  { requestHash: null },
  { requestHash: 'other-instrument' },
  { amountMinor: 2501n },
  { currency: 'USD' },
  { simulated: false },
  { status: 'AUTHORIZED' },
])('requires the owned top-up command %#', async (patch) => {
  const f = retained('topUp');
  f.paymentIntent.findUnique.mockResolvedValue({ ...intent, ...patch });
  await f.rejected();
});

it('preserves the capture while a refund is unresolved', async () => {
  const f = retained('topUp');
  f.journal.findMany.mockResolvedValue([original]);
  f.paymentIntent.findUnique.mockResolvedValue({
    ...intent,
    status: 'CAPTURED',
    refundedAt: null,
    failureReason: 'REFUND_UNKNOWN',
  });
  await expect(f.request()).resolves.toStrictEqual(topUp);
});

function retainedFailure(failureReason: string | null, provider = payment.provider) {
  const f = retained('topUp');
  const failed = {
    ...payment,
    provider,
    status: 'FAILED',
    transactionId: null,
    journalId: null,
    balances: null,
    failureReason,
  };
  f.paymentIntent.findUnique.mockResolvedValue({
    ...intent,
    ...failed,
    id: intent.id,
    amountMinor: 2500n,
    refundedAt: null,
  });
  f.transaction.findFirst.mockResolvedValue(null);
  return { ...f, failed };
}

it.each(['legacy', 'store'] as const)(
  'rejects a %s decline matching a substituted intent provider',
  async (kind) => {
    const f = retainedFailure('DECLINED', 'other');
    f[kind](f.failed);
    await f.rejected();
    expect(f.transaction.findFirst).not.toHaveBeenCalled();
  },
);

it.each([null, '', 'UNKNOWN', 'CAPTURED_REFUND_UNKNOWN', 'REFUND_REQUESTED', 'private text'])(
  'refuses a receipt matching an invalid failure reason %#',
  async (reason) => {
    const f = retainedFailure(reason);
    f.store({ ...f.failed, failureReason: reason ?? 'UNKNOWN' });
    await f.rejected();
  },
);

it.each(['PROVIDER_DECLINED', 'CAPTURE_DECLINED', 'WALLET_BALANCE_LIMIT', 'CAPTURE_NOT_CREDITED'])(
  'replays the terminal failure %s without disclosing balances',
  async (reason) => {
    const f = retainedFailure(reason);
    f.store(f.failed);
    await expect(f.request()).resolves.toStrictEqual(f.failed);
  },
);

it('replays only the recorded failure without inventing a capture', async () => {
  const f = retainedFailure('DECLINED');
  const { failed } = f;
  f.legacy({ ...failed, providerReference: 'private' });
  await expect(f.request()).resolves.toStrictEqual(failed);
  expect(f.transaction.findFirst).toHaveBeenCalledWith({
    where: { organizationId, sourceType: 'PAYMENT_INTENT', sourceReference: intent.id },
    select: { id: true },
  });
  f.transaction.findFirst.mockResolvedValueOnce({ id: 'conflicting-transaction' });
  await f.rejected();
  f.legacy({ ...failed, failureReason: 'substitute' });
  await f.rejected();
  f.store(topUp);
  await f.rejected();
});

it.each([{ reversalJournalId: 'other' }, { refundedAt: '2026-01-01T00:00:00.000Z' }])(
  'rejects substituted reversal evidence %#',
  async (patch) => {
    const f = retained('refund');
    f.store({ ...refund, ...patch });
    await f.rejected();
  },
);

it('refuses to replay a refund with ambiguous top-up evidence', async () => {
  const f = retained('refund');
  f.journal.findMany.mockResolvedValue([reversed, reversal, { ...reversed, id: 'duplicate' }]);
  await f.rejected();
});

it('requires a reversal matching the command reason', async () => {
  const f = retained('refund');
  f.journal.findMany.mockResolvedValue([
    reversed,
    { ...reversal, reversalReason: 'Refund of payment intent-sample: different' },
  ]);
  await f.rejected();
});

it('requires the linked reversal to exist', async () => {
  const f = retained('refund');
  f.journal.findMany.mockResolvedValue([reversed]);
  await f.rejected();
});

it('conceals a refund whose wallet is no longer owned', async () => {
  const f = retained('refund');
  f.wallet.findUnique.mockResolvedValue(foreign);
  await f.rejected('NOT_FOUND');
  expect(f.transaction.findFirst).not.toHaveBeenCalled();
});

it('rejects a refund success before reversal', async () => {
  const f = retained('refund');
  f.paymentIntent.findUnique.mockResolvedValue({ ...intent, status: 'CAPTURED', refundedAt: null });
  await f.rejected();
  expect(f.transaction.findFirst).not.toHaveBeenCalled();
});

it.each(['REFUND_DECLINED', 'REFUND_DECLINED_EARLIER'])(
  'rejects an unverified %s even when the intent is still captured',
  async (refusal) => {
    const f = retained('refund');
    f.legacy({ refusal }, 422);
    await f.rejected();
    f.paymentIntent.findUnique.mockResolvedValue({
      ...intent,
      status: 'CAPTURED',
      refundedAt: null,
    });
    await f.rejected();
  },
);

it('rejects a balanced refund crediting commission revenue', async () => {
  const f = retained('refund');
  const [credit, debit] = reversal.entries;
  const commission = {
    ...credit,
    accountId: 'commission',
    account: { ...credit.account, purpose: 'COMMISSION_REVENUE', accountType: 'REVENUE' },
  };
  const bad = { ...reversal, entries: [commission, debit] };
  f.journal.findMany.mockResolvedValue([reversed, bad]);
  await f.rejected();
});
