import { RastaError, createSystemContext, runWithContext } from '@rasta/nest-common';
import { paymentJournals, platformId } from '../../test/payment-journals';
import type { EconomicEnv } from '../config/env';
import type { LedgerService } from '../ledger/ledger.service';
import type { PrismaService } from '../prisma/prisma.service';
import { hashRequestBody, IdempotencyStore } from '../shared/idempotency';
import { WalletController } from '../wallet/wallet.controller';
import { WalletRepository } from '../wallet/wallet.repository';
import { WalletService } from '../wallet/wallet.service';
import { mockAuthorizationTerms, MockPaymentProvider } from './mock.provider';
import { listPaymentsQuerySchema } from './dto';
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
function fixture(
  route: (typeof routes)[number],
  state: (typeof keyStates)[number],
  instrument?: string,
) {
  const wallet = { findUnique: jest.fn() };
  const paymentIntent = { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() };
  const transaction = { findFirst: jest.fn() };
  const journal = { findMany: jest.fn() };
  const writeTransaction = jest.fn();
  const prisma = {
    client: { wallet, paymentIntent, transaction, journal },
    transaction: writeTransaction,
  } as unknown as PrismaService;
  const ledger = { ownerOf: () => platformId } as unknown as LedgerService;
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
        return new WalletController(wallets, payments, store).topUp(
          id,
          key,
          {
            amountMinor: '2500',
            ...(instrument && { instrument }),
          },
          'Bearer sample-access',
        );
      }
      return new PaymentController(payments, store).refund(id, key, { reason: 'sample refund' });
    });
  const execute = jest.spyOn(payments, route);
  return {
    detail: () => runWithContext(context, () => new PaymentController(payments, store).get(id)),
    list: (query: unknown) =>
      runWithContext(context, () =>
        new PaymentController(payments, store).list(listPaymentsQuerySchema.parse(query)),
      ),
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
    writeTransaction,
    execute,
  };
}

it('uses the same pending refund scope for the boundary and both keyset branches', async () => {
  const { list, paymentIntent, writeTransaction } = fixture('refund', 'fresh');
  const cursor = 'PAY-PREVIOUS';
  const createdAt = new Date('2026-10-10T09:00:00Z');
  const scope = {
    organizationId,
    AND: {
      status: 'CAPTURED',
      refundedAt: null,
      failureReason: {
        in: [
          'REFUND_REQUESTED',
          'REFUND_UNKNOWN',
          'REFUNDED_NOT_REVERSED',
          'REFUND_DECLINED_RELEASE_PENDING',
        ],
      },
    },
  };
  const query = { pendingRefund: 'true', unresolved: 'false', cursor, limit: '2' };
  paymentIntent.findFirst.mockResolvedValueOnce({ id: cursor, createdAt }).mockResolvedValue(null);
  paymentIntent.findMany.mockResolvedValue([]);
  await expect(list(query)).resolves.toEqual({ items: [] });
  expect(paymentIntent.findFirst).toHaveBeenCalledWith({
    where: { ...scope, id: cursor },
    select: { id: true, createdAt: true },
  });
  expect(paymentIntent.findMany).toHaveBeenCalledWith({
    where: { ...scope, OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: cursor } }] },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 2,
  });
  await expect(list(query)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  expect(paymentIntent.findMany).toHaveBeenCalledTimes(1);
  expect(writeTransaction).not.toHaveBeenCalled();
});

it.each([
  { unresolved: 'true' },
  { pendingRefund: '1' },
  { pendingRefund: ['true', 'false'] },
  { walletId: 'WLT-OTHER' },
  { organizationId: foreign.organizationId },
])('rejects invalid pending refund queries %#', (params) => {
  expect(listPaymentsQuerySchema.safeParse({ pendingRefund: 'true', ...params }).success).toBe(
    false,
  );
});

it.each(routes)(
  'conceals a substituted %s target in the same organization before claiming a key',
  async (route) => {
    const { request, read, claim } = fixture(route, 'fresh');
    read.mockResolvedValue({ id: 'other-target', organizationId });
    await expect(request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(claim).not.toHaveBeenCalled();
  },
);

describe.each(routes)('%s ownership before idempotency', (route) => {
  describe.each(keyStates)('%s key', (state) => {
    it.each([
      { target: 'foreign', row: foreign },
      { target: 'missing', row: null },
    ])('conceals a $target target without accessing the store', async ({ row }) => {
      const { request, read, id, run, claim, release } = fixture(route, state);
      read.mockResolvedValue(row && { ...row, id });

      await expect(request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(read).toHaveBeenCalledWith({
        where: route === 'refund' ? { id, organizationId } : { id },
      });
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
// Synthetic v2 vectors bind the receipt to this tenant, creator, wallet and request.
const captureProof = '3c47ff6313268ffc025aa6dda4a12cdea0f4c8ea79f4457cf2da40f8fdc1f70e';
const declineProof = '252fe890d71a21eab38e2e0dc974997aaeead462debadfde04ac9c35fd3ba28d';
const balances = {
  ledgerBalanceMinor: '3100',
  pendingBalanceMinor: '100',
  availableBalanceMinor: '3000',
};
const refundedAt = '2026-01-02T03:04:05.000Z';
const reversalPostedAt = '2026-01-02T03:04:02.321Z';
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
  providerReference: `mock_${payment.paymentIntentId}`,
  idempotencyKey: key,
  transactionId: topUp.transactionId,
  status: 'REFUNDED',
  failureReason: null,
  createdAt: new Date('2026-01-01T10:00:00Z'),
  authorizedAt: null,
  capturedAt: new Date('2026-01-01T10:01:00Z'),
  failedAt: null,
  refundedAt: new Date(refundedAt),
  requestHash: hashRequestBody({ walletId, amountMinor: '2500', currency, instrument: null }),
};
const ledgerAccountId = 'account';

function retained(route: (typeof routes)[number], instrument?: string) {
  const f = fixture(route, 'retained', instrument);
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
    ledgerAccountId,
  });
  const row = route === 'topUp' ? intent : { ...intent, idempotencyKey: 'original-top-up-key' };
  f.paymentIntent.findUnique.mockResolvedValue(row);
  f.transaction.findFirst.mockResolvedValue({ id: 'tx' });
  const {
    journal: capture,
    reversal: reversalHeader,
    debit,
    walletDebit,
    clearingCredit,
  } = paymentJournals(row, ledgerAccountId, topUp.journalId, refund.reversalJournalId);
  const reversal = { ...reversalHeader, postedAt: new Date(reversalPostedAt) };
  capture.reversedBy = { id: reversal.id };
  f.journal.findMany.mockResolvedValue([reversal, capture]);
  const rejected = async (code = 'INTERNAL_ERROR'): Promise<void> => {
    await expect(f.request()).rejects.toMatchObject({ code });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.writeTransaction).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
  };
  return {
    ...f,
    row,
    view,
    success,
    store,
    legacy,
    rejected,
    capture,
    reversal,
    debit,
    walletDebit,
    clearingCredit,
  };
}

describe('refund evidence on the owner detail', () => {
  it('rechecks the linked posting without a claim, write, reason or journal identifiers', async () => {
    const f = retained('refund');
    const detail = await f.detail();
    expect(detail).toMatchObject({
      status: 'REFUNDED',
      refundJournal: 'POSTED',
      refundJournalPostedAt: reversalPostedAt,
      refundedAt,
    });
    expect(detail).not.toHaveProperty('journalId');
    expect(detail).not.toHaveProperty('reversalJournalId');
    expect(JSON.stringify(detail)).not.toContain('sample refund');
    expect(f.wallet.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: walletId, organizationId },
      }),
    );
    f.journal.findMany.mockResolvedValue([f.capture]);
    await expect(f.detail()).resolves.toMatchObject({
      refundJournal: 'UNVERIFIED',
      refundJournalPostedAt: null,
    });
    expect(f.writeTransaction).not.toHaveBeenCalled();
    expect(f.claim).not.toHaveBeenCalled();
  });

  it('rejects a foreign intent before reading financial evidence', async () => {
    const f = retained('refund');
    f.paymentIntent.findUnique.mockResolvedValue({ ...f.row, ...foreign });
    await expect(f.detail()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(f.wallet.findUnique).not.toHaveBeenCalled();
  });

  it('does not verify a pending provider refund', async () => {
    const f = retained('refund');
    f.paymentIntent.findUnique.mockResolvedValue({
      ...f.row,
      status: 'CAPTURED',
      failureReason: 'REFUNDED_NOT_REVERSED',
      refundedAt: null,
    });
    await expect(f.detail()).resolves.toMatchObject({
      refundJournal: null,
      refundJournalPostedAt: null,
    });
    expect(f.wallet.findUnique).not.toHaveBeenCalled();
  });

  it.each<[string, (f: ReturnType<typeof retained>) => void]>([
    ['missing wallet', (f) => f.wallet.findUnique.mockResolvedValue(null)],
    [
      'foreign wallet',
      (f) =>
        f.wallet.findUnique.mockResolvedValue({
          id: walletId,
          ...foreign,
          currency,
          ledgerAccountId,
        }),
    ],
    ['missing transaction', (f) => f.transaction.findFirst.mockResolvedValue(null)],
    ['foreign reversal', (f) => (f.reversal.organizationId = foreign.organizationId)],
    ['posting before capture', (f) => (f.reversal.postedAt = f.row.createdAt)],
    ['posting after refund', (f) => (f.reversal.postedAt = new Date(Date.parse(refundedAt) + 1))],
    ['invalid posting time', (f) => (f.reversal.postedAt = new Date(NaN))],
    [
      'impossible chronology',
      (f) =>
        f.paymentIntent.findUnique.mockResolvedValue({ ...f.row, refundedAt: f.row.createdAt }),
    ],
    [
      'wrong provider reference',
      (f) =>
        f.paymentIntent.findUnique.mockResolvedValue({ ...f.row, providerReference: 'mock_other' }),
    ],
  ])('does not attest a refund with %s', async (_, change) => {
    const f = retained('refund');
    change(f);
    await expect(f.detail()).resolves.toMatchObject({
      refundJournal: 'UNVERIFIED',
      refundJournalPostedAt: null,
    });
  });
});

it('checks the durable creator even when a retained top-up claim permits replay', async () => {
  const f = retained('topUp');
  f.paymentIntent.findUnique.mockResolvedValue({ ...intent, createdBySubject: 'another-creator' });
  await f.rejected('IDEMPOTENCY_KEY_REUSED');
  expect(f.transaction.findFirst).not.toHaveBeenCalled();
});

describe.each(routes)('%s retained payment', (route) => {
  it.each([
    null,
    '',
    `${intent.providerReference}0`,
    `${intent.providerReference}_fail-refund:OTHER`,
    `${intent.providerReference}_lose-refund:ISSUER_TIMEOUT,lose-refund:ISSUER_TIMEOUT`,
  ])(
    'rejects invalid provider reference %# despite a valid reversal and receipt',
    async (providerReference) => {
      const f = retained(route);
      f.paymentIntent.findUnique.mockResolvedValue({ ...f.row, providerReference });
      await f.rejected();
      expect(f.transaction.findFirst).not.toHaveBeenCalled();
      expect(f.journal.findMany).not.toHaveBeenCalled();
    },
  );

  it('accepts a canonical reference after a lost refund answer is reconciled', async () => {
    const instrument = 'lose-refund:ISSUER_TIMEOUT';
    const f = retained(route, instrument);
    f.paymentIntent.findUnique.mockResolvedValue({
      ...f.row,
      providerReference: `${intent.providerReference}_${instrument}`,
      requestHash: hashRequestBody({ walletId, amountMinor: '2500', currency, instrument }),
    });
    const expected = route === 'topUp' ? { ...topUp, receiptProof: captureProof } : refund;
    await expect(f.request()).resolves.toStrictEqual(expected);
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.writeTransaction).not.toHaveBeenCalled();
  });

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
    const expected = route === 'topUp' ? { ...f.view, receiptProof: captureProof } : f.view;
    await expect(f.request()).resolves.toStrictEqual(expected);
    await expect(f.request()).resolves.toStrictEqual(expected);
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

  it.each<[string, (f: ReturnType<typeof retained>) => void]>([
    ['foreign clearing leg', (f) => (f.clearingCredit.organizationId = 'other')],
    ['foreign wallet account', (f) => (f.walletDebit.account.organizationId = 'other')],
    ['wrong clearing direction', (f) => (f.clearingCredit.direction = 'DEBIT')],
    ['mismatched reversal id', (f) => (f.reversal.id = 'other')],
    [
      'balanced reversal for a different amount',
      (f) => {
        f.walletDebit.amountMinor = 1n;
        f.clearingCredit.amountMinor = 1n;
      },
    ],
    [
      'balanced reversal to commission revenue',
      (f) => {
        f.clearingCredit.accountId = 'commission';
        f.clearingCredit.account.purpose = 'COMMISSION_REVENUE';
        f.clearingCredit.account.accountType = 'REVENUE';
      },
    ],
    ['wrong clearing debit', (f) => (f.debit.amountMinor -= 1n)],
    ['foreign capture', (f) => (f.capture.organizationId = 'other')],
    [
      'duplicate capture',
      (f) =>
        f.journal.findMany.mockResolvedValue([
          f.capture,
          f.reversal,
          { ...f.capture, id: 'other', entries: [] },
        ]),
    ],
    ['missing reversal', (f) => f.journal.findMany.mockResolvedValue([f.capture])],
    [
      'duplicate reversal',
      (f) =>
        f.journal.findMany.mockResolvedValue([
          f.capture,
          f.reversal,
          { ...f.reversal, id: 'other' },
        ]),
    ],
    ['unlinked capture', (f) => (f.capture.reversedBy = null)],
    ['unrelated reversal', (f) => (f.reversal.reversesId = 'other')],
    ['reversed reversal', (f) => (f.reversal.reversedBy = { id: 'again' })],
    [
      'wrong refund reference',
      (f) => (f.reversal.reversalReason = 'Refund of payment other: sample refund'),
    ],
    ['foreign reversal', (f) => (f.reversal.organizationId = 'other')],
    ['different transaction', (f) => (f.reversal.transactionId = 'other')],
    ['extra foreign reversal leg', (f) => (f.reversal._count.entries = 3)],
    ['missing clearing credit', (f) => f.reversal.entries.pop()],
    ['substituted clearing account', (f) => (f.clearingCredit.accountId = 'other')],
    ['foreign clearing owner', (f) => (f.clearingCredit.account.organizationId = 'other')],
    ['wrong clearing currency', (f) => (f.clearingCredit.currency = 'USD')],
    ['wrong clearing amount', (f) => (f.clearingCredit.amountMinor += 1n)],
    ['wrong clearing type', (f) => (f.clearingCredit.account.accountType = 'LIABILITY')],
    ['substituted wallet', (f) => (f.walletDebit.accountId = 'other')],
    ['wrong wallet direction', (f) => (f.walletDebit.direction = 'CREDIT')],
    ['foreign wallet leg', (f) => (f.walletDebit.organizationId = 'other')],
  ])('does not replay a receipt with %s', async (_, change) => {
    const f = retained(route);
    change(f);
    await f.rejected();
    if (route === 'refund') {
      await expect(f.detail()).resolves.toMatchObject({ refundJournal: 'UNVERIFIED' });
    }
  });

  it.each(['transaction', 'journal'] as const)('requires the matching %s', async (name) => {
    const f = retained(route);
    if (name === 'journal') f.journal.findMany.mockResolvedValue([]);
    else f.transaction.findFirst.mockResolvedValue(null);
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

it('rejects a reversed capture while the intent still says CAPTURED', async () => {
  const f = retained('topUp');
  f.paymentIntent.findUnique.mockResolvedValue({ ...intent, status: 'CAPTURED', refundedAt: null });
  f.journal.findMany.mockResolvedValue([f.capture]);
  await f.rejected();
});

it.each([null, 'mock_other-intent', `${intent.providerReference}_lose-refund:ISSUER_TIMEOUT`])(
  'rejects a capture with a reference inconsistent with the original instrument %#',
  async (providerReference) => {
    const f = retained('topUp');
    f.paymentIntent.findUnique.mockResolvedValue({
      ...intent,
      status: 'CAPTURED',
      refundedAt: null,
      providerReference,
    });
    f.journal.findMany.mockResolvedValue([{ ...f.capture, reversedBy: null }]);
    await f.rejected();
    expect(f.transaction.findFirst).not.toHaveBeenCalled();
  },
);

it('preserves the capture while a refund is unresolved', async () => {
  const f = retained('topUp');
  f.paymentIntent.findUnique.mockResolvedValue({
    ...intent,
    status: 'CAPTURED',
    refundedAt: null,
    failureReason: 'REFUND_UNKNOWN',
  });
  f.journal.findMany.mockResolvedValue([{ ...f.capture, reversedBy: null }]);
  await expect(f.request()).resolves.toStrictEqual({ ...topUp, receiptProof: captureProof });
});

function retainedFailure(
  failureReason: string | null,
  instrument = 'fail:',
  provider = payment.provider,
) {
  const f = retained('topUp', instrument);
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
    providerReference: instrument.startsWith('fail:')
      ? null
      : mockAuthorizationTerms(intent.id, instrument).providerReference,
    requestHash: hashRequestBody({ walletId, amountMinor: '2500', currency, instrument }),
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
    const f = retainedFailure('PROVIDER_DECLINED', 'fail:', 'other');
    f[kind](f.failed);
    await f.rejected();
    expect(f.transaction.findFirst).not.toHaveBeenCalled();
  },
);

it.each([
  null,
  '',
  'UNKNOWN',
  'DECLINED',
  'CAPTURE_DECLINED',
  'CAPTURED_REFUND_UNKNOWN',
  'REFUND_REQUESTED',
  'private text',
])('refuses a receipt matching an invalid failure reason %#', async (reason) => {
  const f = retainedFailure(reason);
  f.store({ ...f.failed, failureReason: reason ?? 'UNKNOWN' });
  await f.rejected();
});

it.each([
  ['PROVIDER_DECLINED', 'sample'],
  ['CAPTURE_NOT_CREDITED', 'fail-refund:NOT_PERMITTED'],
  ['WALLET_BALANCE_LIMIT', 'hang-refund:ISSUER_TIMEOUT'],
])('rejects a matching receipt for an impossible %s on %s', async (reason, instrument) => {
  const f = retainedFailure(reason, instrument);
  f.store(f.failed);
  await f.rejected();
});

it.each(['fail:INSUFFICIENT_FUNDS', 'fail-capture:ISSUER_TIMEOUT', 'fail-refund:NOT_PERMITTED'])(
  'rejects refunded evidence inconsistent with %s',
  async (instrument) => {
    const f = retained('topUp', instrument);
    f.paymentIntent.findUnique.mockResolvedValue({
      ...intent,
      providerReference: mockAuthorizationTerms(intent.id, instrument).providerReference,
      requestHash: hashRequestBody({ walletId, amountMinor: '2500', currency, instrument }),
    });
    await f.rejected();
  },
);

it.each([
  ['PROVIDER_DECLINED', 'fail:'],
  ['ISSUER_TIMEOUT', 'fail-capture:ISSUER_TIMEOUT'],
  ['WALLET_BALANCE_LIMIT', 'sample'],
  ['CAPTURE_NOT_CREDITED', 'lose-refund:ISSUER_TIMEOUT'],
  ['UNSUPPORTED_DIRECTIVE', 'fail:private'],
  ['NOT_PERMITTED', 'fail:NOT_PERMITTED,fail-capture:ISSUER_TIMEOUT'],
])('replays the terminal failure %s without disclosing balances', async (reason, instrument) => {
  const f = retainedFailure(reason, instrument);
  f.store(f.failed);
  await expect(f.request()).resolves.toStrictEqual({
    ...f.failed,
    receiptProof: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
});

it('replays only the recorded failure without inventing a capture', async () => {
  const f = retainedFailure('PROVIDER_DECLINED');
  const { failed } = f;
  f.legacy({ ...failed, providerReference: 'private' });
  await expect(f.request()).resolves.toStrictEqual({ ...failed, receiptProof: declineProof });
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

it('requires a reversal matching the command and original credit', async () => {
  const f = retained('refund');
  f.reversal.reversalReason = 'Refund of payment intent-sample: different reason';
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
