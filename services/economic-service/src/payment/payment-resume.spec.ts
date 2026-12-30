import type { Server } from 'node:http';
import { inspect } from 'node:util';
import { type INestApplication, VersioningType } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import type { Logger } from '@rasta/logging';
import {
  AllExceptionsFilter,
  createSystemContext,
  RastaError,
  RolesGuard,
  runWithContext,
} from '@rasta/nest-common';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import type * as Ulid from 'ulid';
import responses from '../../../../packages/testing/fixtures/wallet-top-up-responses.json';
import { refundJournal, topUpJournal } from '../../test/payment-journal.fixture';
import { paymentJournals, platformId } from '../../test/payment-journals';
import type { EconomicEnv } from '../config/env';
import {
  ECONOMIC_EVENTS,
  paymentFailedPayload,
  paymentReconciliationEscalatedPayload,
} from '../events/events';
import type { PaymentIntent } from '../generated/prisma';
import { LedgerService } from '../ledger/ledger.service';
import { withCommitReporting } from '../prisma/commit-reporting';
import type { PrismaService } from '../prisma/prisma.service';
import { IdempotencyStore } from '../shared/idempotency';
import { WalletController } from '../wallet/wallet.controller';
import { walletBalanceLimit, WalletRepository } from '../wallet/wallet.repository';
import { WalletService } from '../wallet/wallet.service';
import {
  ALREADY_REFUNDED,
  mockAuthorizationTerms,
  MockPaymentProvider,
  MockPaymentProviderFixtureStore,
} from './mock.provider';
import { PaymentReconciler } from './payment-reconciler';
import {
  type ClaimedTask,
  PAYMENT_RECONCILER,
  type PaymentReconciliationRepository,
} from './payment-reconciliation.repository';
import { topUpRequestHash } from './payment-replay';
import { PaymentController } from './payment.controller';
import {
  CAPTURED_NOT_CREDITED,
  CAPTURED_REFUND_UNKNOWN,
  PaymentService,
  REFUND_UNKNOWN,
  REFUNDED_NOT_REVERSED,
} from './payment.service';
import type { PaymentProvider, RefundRequest } from './provider';
import { PROVIDER_TIMEOUT, TimedPaymentProvider } from './provider-timeout';

const unresolvedTopUp = {
  code: 'BUSINESS_RULE_VIOLATION',
  details: [{ path: 'topUp', code: 'TOP_UP_UNRESOLVED' }],
};

const organizationId = 'ORG_1';
const walletId = 'WLT_00000000000000000000000001';
const key = 'sub_00000000000000000000000001';
const creator = createSystemContext({
  correlationId: 'sample-retry',
  authType: 'USER',
  roles: ['ORGANIZATION_ADMIN'],
  organizationId,
  organizationIds: [organizationId],
  userId: 'sample-user',
  issuer: 'http://keycloak.test/realms/rasta',
  subject: 'USR_1',
});
const balances = {
  ledgerBalanceMinor: 2500n,
  pendingBalanceMinor: 0n,
  availableBalanceMinor: 2500n,
};
const states = ['FAILED', 'CAPTURED', 'AUTHORIZED', 'CREATED', 'REFUNDED'] as const;
const reasons: Partial<Record<(typeof states)[number], string>> = {
  FAILED: 'INSUFFICIENT_FUNDS',
  AUTHORIZED: CAPTURED_NOT_CREDITED,
};

const defaultTerms = { amountMinor: 2500n, currency: 'IRR' };

// Only the intent survives between requests. A purged claim accepts the insert
// immediately. An expired one collides first, then the real store reclaims it.
function retry(
  claim: 'expired' | 'purged',
  status: (typeof states)[number],
  terms = defaultTerms,
  journalId = 'sample-journal',
) {
  const originalInstrument = status === 'FAILED' ? 'fail:INSUFFICIENT_FUNDS' : undefined;
  const intent = {
    id: 'sample-intent',
    providerReference: status === 'CREATED' || status === 'FAILED' ? null : 'mock_sample-intent',
    organizationId,
    walletId,
    idempotencyKey: key,
    createdBy: creator.userId,
    createdByIssuer: creator.issuer ?? null,
    createdBySubject: creator.subject ?? null,
    ...terms,
    provider: 'mock',
    simulated: true,
    requestHash: topUpRequestHash(walletId, terms.amountMinor, terms.currency, originalInstrument),
    status,
    capturedAt: null,
    failedAt: null,
    refundedAt: null,
    transactionId: status === 'CAPTURED' ? 'sample-transaction' : null,
    failureReason: reasons[status] ?? null,
  };
  const idempotencyKey = {
    create: jest.fn(),
    findUnique: jest.fn(),
    deleteMany: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  if (claim === 'expired') {
    idempotencyKey.create.mockRejectedValueOnce({ code: 'P2002' });
    idempotencyKey.findUnique.mockResolvedValue({ expiresAt: new Date(0) });
  }
  const wallet = {
    id: walletId,
    ledgerAccountId: 'sample-account',
    organizationId,
    status: 'ACTIVE',
    currency: terms.currency,
    ...balances,
  };
  const tx = {
    idempotencyKey,
    $queryRaw: jest.fn(async () => [{ status: intent.status }]),
    wallet: { findUnique: jest.fn().mockResolvedValue(wallet) },
    walletHold: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    paymentRefundDecline: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    paymentIntent: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amountMinor: null } }),
      create: jest.fn(async ({ data }: { data: Partial<typeof intent> }) =>
        Object.assign(intent, data),
      ),
      findUnique: jest.fn(async (): Promise<typeof intent | null> => ({ ...intent })),
      findUniqueOrThrow: jest.fn(async () => ({ ...intent })),
      update: jest.fn(async ({ data }: { data: Partial<typeof intent> }) =>
        Object.assign(intent, data),
      ),
    },
    transaction: {
      create: jest.fn(),
      findFirst: jest
        .fn()
        .mockImplementation(async () =>
          intent.transactionId ? { id: intent.transactionId } : null,
        ),
    },
    journal: {
      findMany: jest.fn(),
    },
  };
  const transaction = async (work: (client: typeof tx) => Promise<unknown>): Promise<unknown> => {
    const before = { ...intent };
    try {
      return await work(tx);
    } catch (error) {
      Object.assign(intent, before);
      throw error;
    }
  };
  const prisma = {
    client: { ...tx, $transaction: transaction },
    transaction,
  } as unknown as PrismaService;
  const env = {
    ECONOMIC_PLATFORM_ORGANIZATION_ID: platformId,
    ECONOMIC_IDEMPOTENCY_TTL_HOURS: 24,
    OIDC_ISSUER_URL: creator.issuer,
  } as EconomicEnv;
  const repository = new WalletRepository(prisma);
  const ledger = {
    resolveAccount: jest.fn().mockResolvedValue({ id: 'sample-account', organizationId }),
    post: jest.fn().mockResolvedValue({ id: 'sample-post' }),
    enqueue: jest.fn(),
    reverse: jest.fn(),
    ownerOf: jest.fn(),
  };
  ledger.ownerOf.mockReturnValue(platformId);
  const evidence = paymentJournals(intent, wallet.ledgerAccountId, journalId, 'sample-reversal');
  tx.journal.findMany.mockImplementation(() =>
    intent.status === 'REFUNDED' || ledger.reverse.mock.calls.length > 0
      ? [{ ...evidence.journal, reversedBy: { id: evidence.reversal.id } }, evidence.reversal]
      : [evidence.journal],
  );
  const wallets = new WalletService(repository, ledger as unknown as LedgerService, prisma, env);
  const credit = jest.spyOn(wallets, 'credit').mockResolvedValue({ journalId, balances });
  const lock = jest.spyOn(repository, 'lock').mockResolvedValue([wallet]);
  const provider = {
    name: 'mock',
    simulated: true,
    authorize: jest.fn(),
    capture: jest.fn(),
    refund: jest.fn(),
  };
  const reconciliation = { open: jest.fn(), recordOutcome: jest.fn(), close: jest.fn() };
  const payments = new PaymentService(
    prisma,
    ledger as unknown as LedgerService,
    wallets,
    repository,
    provider as unknown as PaymentProvider,
    reconciliation as unknown as PaymentReconciliationRepository,
    env,
  );
  const store = new IdempotencyStore(prisma, env);
  const controller = new WalletController(wallets, payments, store);
  const request = (
    actor = creator,
    amountMinor = '2500',
    instrument: string | undefined = originalInstrument,
    bearer = 'sample-access',
  ) =>
    runWithContext(actor, async () =>
      controller.topUp(
        walletId,
        key,
        { amountMinor, instrument },
        bearer ? 'Bearer ' + bearer : undefined,
      ),
    );
  const refused = async (actor = creator, amountMinor = '2500'): Promise<void> => {
    await expect(request(actor, amountMinor)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
      message: RastaError.idempotencyKeyReused().message,
    });
    expect(tx.paymentIntent.findUnique).toHaveBeenCalledWith({
      where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: key } },
    });
    expect(idempotencyKey.create).toHaveBeenCalledTimes(claim === 'expired' ? 2 : 1);
    expect(idempotencyKey.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        organizationId,
        key,
        state: 'IN_PROGRESS',
        claimToken: expect.any(String),
      }),
    });
    expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(tx.journal.findMany).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(tx.paymentIntent.update).not.toHaveBeenCalled();
    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(credit).not.toHaveBeenCalled();
    expect(ledger.enqueue).not.toHaveBeenCalled();
    expect(provider.authorize).not.toHaveBeenCalled();
    expect(provider.capture).not.toHaveBeenCalled();
    expect(provider.refund).not.toHaveBeenCalled();
  };
  return {
    ...evidence,
    prisma,
    env,
    request,
    originalInstrument,
    refused,
    reconciliation,
    lockIntent: jest.spyOn(payments, 'lockIntent'),
    lock,
    intent,
    tx,
    credit,
    ledger,
    provider,
    wallet,
    wallets,
    repository,
    payments,
    store,
  };
}

describe.each(['fail:INSUFFICIENT_FUNDS', 'fail-capture:INSUFFICIENT_FUNDS'])(
  'durable top-up with %s',
  (instrument) => {
    const reference = mockAuthorizationTerms('sample-intent', instrument).providerReference;
    const issued = instrument.startsWith('fail:') ? null : reference;
    it.each([
      ['CAPTURED', null, reference],
      ['AUTHORIZED', CAPTURED_NOT_CREDITED, reference],
      ['FAILED', 'ISSUER_TIMEOUT', issued],
      ['FAILED', 'INSUFFICIENT_FUNDS', 'mock_other-intent'],
      ['FAILED', 'INSUFFICIENT_FUNDS', issued === null ? reference : null],
      ['FAILED', 'CAPTURE_NOT_CREDITED', reference],
    ] as const)(
      'rejects contradictory %s / %s / %s',
      async (status, failureReason, providerReference) => {
        const f = retry('purged', status);
        f.intent.requestHash = topUpRequestHash(walletId, 2500n, 'IRR', instrument);
        f.intent.failureReason = failureReason;
        f.intent.providerReference = providerReference;
        const dto = { amountMinor: '2500', instrument, idempotencyKey: key };
        await expect(
          runWithContext(creator, () => f.payments.topUpReplay(walletId, dto)),
        ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
        await expect(f.request(creator, '2500', instrument)).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
        });
        expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
        expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
        expect(f.tx.transaction.create).not.toHaveBeenCalled();
        expect(f.credit).not.toHaveBeenCalled();
        expect(f.ledger.enqueue).not.toHaveBeenCalled();
        expect(f.provider.authorize).not.toHaveBeenCalled();
        expect(f.provider.capture).not.toHaveBeenCalled();
        expect(f.provider.refund).not.toHaveBeenCalled();
      },
    );
  },
);

it.each([
  ['AUTHORIZED', CAPTURED_NOT_CREDITED, 'hang-refund:'],
  ['AUTHORIZED', CAPTURED_NOT_CREDITED, 'lose-refund:'],
  ['AUTHORIZED', 'ISSUER_TIMEOUT', 'sample'],
  ['CAPTURED', 'ISSUER_TIMEOUT', 'sample'],
  ['CAPTURED', 'REFUNDED_NOT_REVERSED', 'fail-refund:NOT_PERMITTED'],
  ['CAPTURED', 'REFUND_DECLINED_RELEASE_PENDING', 'lose-refund:'],
] as const)('rejects %s marker %s inconsistent with %s', async (status, marker, instrument) => {
  const f = retry('purged', status);
  f.intent.requestHash = topUpRequestHash(walletId, 2500n, 'IRR', instrument);
  f.intent.providerReference = mockAuthorizationTerms(f.intent.id, instrument).providerReference;
  f.intent.failureReason = marker;
  await expect(f.request(creator, '2500', instrument)).rejects.toMatchObject({
    code: 'INTERNAL_ERROR',
  });
  expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
  expect(f.lockIntent).not.toHaveBeenCalled();
  expect(f.credit).not.toHaveBeenCalled();
});

describe.each(['expired', 'purged'] as const)('%s top-up claim', (claim) => {
  it.each([
    ['CAPTURED', 'REFUND_REQUESTED'],
    ['CAPTURED', 'REFUND_UNKNOWN'],
    ['CAPTURED', 'REFUNDED_NOT_REVERSED'],
    ['CAPTURED', 'REFUND_DECLINED_RELEASE_PENDING'],
    ['AUTHORIZED', CAPTURED_REFUND_UNKNOWN],
  ] as const)('keeps %s / %s unresolved without moving money', async (status, marker) => {
    const f = retry(claim, status);
    f.intent.failureReason = marker;
    await expect(f.request()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.tx.transaction.create).not.toHaveBeenCalled();
    expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.provider.authorize).not.toHaveBeenCalled();
    expect(f.provider.capture).not.toHaveBeenCalled();
    expect(f.provider.refund).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
  });

  async function rejected(f: ReturnType<typeof retry>, amount = '2500'): Promise<void> {
    await expect(f.request(creator, amount)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.tx.idempotencyKey.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        organizationId,
        key,
        state: 'IN_PROGRESS',
        claimToken: expect.any(String),
      }),
    });
    expect(f.tx.transaction.create).not.toHaveBeenCalled();
    expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
    expect(f.provider.authorize).not.toHaveBeenCalled();
    expect(f.provider.capture).not.toHaveBeenCalled();
    expect(f.provider.refund).not.toHaveBeenCalled();
  }

  it.each(['FAILED', 'CAPTURED'] as const)(
    'rejects a substituted provider on %s before taking locks',
    async (status) => {
      const f = retry(claim, status);
      f.intent.provider = 'other';
      await rejected(f);
      expect(f.lockIntent).not.toHaveBeenCalled();
    },
  );

  it.each(['CAPTURED', 'AUTHORIZED', 'FAILED'] as const)(
    'rejects a substituted 999 on %s with the original hash for 10',
    async (status) => {
      const f = retry(claim, status);
      f.intent.requestHash = topUpRequestHash(walletId, 10n, 'IRR', f.originalInstrument);
      f.intent.amountMinor = 999n;
      await rejected(f, '10');
      expect(f.lockIntent).not.toHaveBeenCalled();
    },
  );

  it.each([
    { walletId: 'other-wallet' },
    { organizationId: 'other-org' },
    { currency: 'USD' },
    { simulated: false },
    { provider: 'other' },
    { idempotencyKey: 'other-key' },
  ])('refuses substituted intent terms %j before taking locks', async (fields) => {
    const f = retry(claim, 'AUTHORIZED');
    Object.assign(f.intent, fields);
    await rejected(f);
    expect(f.lockIntent).not.toHaveBeenCalled();
  });

  it.each(['CAPTURED', 'AUTHORIZED', 'FAILED'] as const)(
    'checks %s again under lock',
    async (status) => {
      const f = retry(claim, status);
      f.tx.paymentIntent.findUniqueOrThrow.mockResolvedValue({ ...f.intent, amountMinor: 999n });
      await rejected(f);
      expect(f.lockIntent).toHaveBeenCalledWith(f.tx, f.intent.id, organizationId);
      expect(f.tx.paymentIntent.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: f.intent.id, organizationId },
      });
      expect(f.lock).not.toHaveBeenCalled();
    },
  );

  it.each(['AUTHORIZED', 'CAPTURED'] as const)(
    'rejects missing or crossed references on %s',
    async (status) => {
      for (const providerReference of [
        null,
        'mock_other',
        'mock_sample-intent_fail-refund:NOT_PERMITTED',
      ]) {
        const f = retry(claim, status);
        Object.assign(f.intent, { providerReference });
        await rejected(f);
        expect(f.lockIntent).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['AUTHORIZED', 'CAPTURED', 'FAILED'] as const)(
    'rechecks the exact %s reference under lock',
    async (status) => {
      const f = retry(claim, status);
      f.tx.paymentIntent.findUniqueOrThrow.mockResolvedValue({
        ...f.intent,
        providerReference: 'mock_sample-intent_fail-refund:NOT_PERMITTED',
      });
      await rejected(f);
      expect(f.lock).not.toHaveBeenCalled();
    },
  );

  it('rejects a crossed reference on the locked read after an ambiguous capture write', async () => {
    const f = retry(claim, 'AUTHORIZED');
    f.tx.paymentIntent.findUniqueOrThrow
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValueOnce({ ...f.intent, providerReference: 'mock_other' });
    await rejected(f);
    expect(f.lockIntent).toHaveBeenCalledTimes(2);
  });

  it('recovers once with the exact reference issued for the original instrument', async () => {
    const f = retry(claim, 'AUTHORIZED');
    const instrument = 'fail-refund:NOT_PERMITTED';
    f.intent.requestHash = topUpRequestHash(walletId, 2500n, 'IRR', instrument);
    f.intent.providerReference = 'mock_sample-intent_fail-refund:NOT_PERMITTED';
    const request = () => f.request(creator, '2500', instrument);
    const result = await request();
    expect(result.status).toBe('CAPTURED');
    await expect(request()).resolves.toStrictEqual(result);
    expect(f.credit).toHaveBeenCalledTimes(1);
    expect(f.ledger.enqueue).toHaveBeenCalledTimes(1);
    expect(f.provider.capture).not.toHaveBeenCalled();
  });

  it('refuses a capture whose recovery marker changed under lock', async () => {
    const f = retry(claim, 'AUTHORIZED');
    f.tx.paymentIntent.findUniqueOrThrow.mockResolvedValue({ ...f.intent, failureReason: null });
    await rejected(f);
  });

  it.each([
    { id: 'other-wallet' },
    { organizationId: 'other-org' },
    { ledgerAccountId: 'other-account' },
    { currency: 'USD' },
  ])('checks locked wallet ownership and terms %j', async (fields) => {
    const f = retry(claim, 'AUTHORIZED');
    f.lock.mockResolvedValue([{ ...f.wallet, ...fields }]);
    await rejected(f);
    expect(f.lock).toHaveBeenCalledWith(f.tx, [walletId], organizationId);
  });

  it.each(['transaction', 'journal'] as const)('requires matching %s evidence', async (source) => {
    const f = retry(claim, 'CAPTURED');
    if (source === 'journal') f.tx.journal.findMany.mockResolvedValue([]);
    else f.tx.transaction.findFirst.mockResolvedValue(null);
    await rejected(f);
  });

  it.each<[string, (f: ReturnType<typeof retry>) => void]>([
    ['wrong clearing debit', (f) => (f.debit.amountMinor += 1n)],
    ['foreign clearing account', (f) => (f.debit.account.organizationId = 'other')],
    ['extra foreign entry', (f) => (f.journal._count.entries = 3)],
    [
      'wrong transaction',
      (f) => f.tx.journal.findMany.mockResolvedValue([{ ...f.journal, transactionId: 'other' }]),
    ],
    [
      'duplicate capture',
      (f) =>
        f.tx.journal.findMany.mockResolvedValue([f.journal, { ...f.journal, id: 'duplicate' }]),
    ],
    ['already reversed credit', (f) => (f.journal.reversedBy = { id: 'reversal' })],
  ])('refuses capture recovery with %s', async (_, change) => {
    const f = retry(claim, 'CAPTURED');
    change(f);
    await rejected(f);
  });

  it('refuses a decline with a dangling transaction id', async () => {
    const f = retry(claim, 'FAILED');
    f.intent.transactionId = 'dangling-transaction';
    f.tx.transaction.findFirst.mockResolvedValue(null);
    await rejected(f);
  });

  it('refuses to save a decline when a transaction names the locked intent', async () => {
    const f = retry(claim, 'FAILED');
    f.tx.transaction.findFirst.mockResolvedValue({ id: 'conflicting-transaction' });
    await rejected(f);
    expect(f.tx.transaction.findFirst).toHaveBeenCalledWith({
      where: { organizationId, sourceType: 'PAYMENT_INTENT', sourceReference: f.intent.id },
      select: { id: true },
    });
    expect(f.tx.journal.findMany).not.toHaveBeenCalled();
  });

  it.each([
    null,
    '',
    'UNKNOWN',
    'ISSUER_TIMEOUT',
    CAPTURED_NOT_CREDITED,
    'REFUND_UNKNOWN',
    'private text',
  ])('refuses a nonterminal or invalid reason under lock %#', async (failureReason) => {
    const f = retry(claim, 'FAILED');
    f.tx.paymentIntent.findUniqueOrThrow.mockResolvedValue({ ...f.intent, failureReason });
    await rejected(f);
  });

  it('does not save a recovery reply if the credit journal cannot be proved', async () => {
    const f = retry(claim, 'AUTHORIZED');
    f.tx.journal.findMany.mockResolvedValue([]);
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.credit).toHaveBeenCalledTimes(1);
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
  });

  it.each(states)(
    'hides %s from a different subject even with the same platform id',
    async (status) => {
      await retry(claim, status).refused({ ...creator, subject: 'different-subject' });
    },
  );

  it.each(['FAILED', 'CAPTURED'] as const)(
    'returns %s to the same identity after a platform id change',
    async (status) => {
      const f = retry(claim, status);
      await expect(f.request({ ...creator, userId: 'new-id' })).resolves.toMatchObject({
        status,
        paymentIntentId: f.intent.id,
      });
      expect(f.lock).toHaveBeenCalledWith(f.tx, [walletId], organizationId);
      expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(f.credit).not.toHaveBeenCalled();
    },
  );

  it('keeps a failed ledger credit unresolved after the refund was declined', async () => {
    const f = retry(claim, 'AUTHORIZED');
    f.credit.mockRejectedValueOnce(RastaError.internal('private ledger failure'));
    await expect(f.request()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.provider.authorize).not.toHaveBeenCalled();
    expect(f.provider.capture).not.toHaveBeenCalled();
    expect(f.provider.refund).not.toHaveBeenCalled();
    expect(f.intent.failureReason).toBe(CAPTURED_NOT_CREDITED);
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
  });

  it('lets only the creator finish a stranded capture once across further purges', async () => {
    const f = retry(claim, 'AUTHORIZED');
    await f.refused({ ...creator, issuer: 'https://other.example' });
    const result = await f.request();
    expect(result).toMatchObject({ status: 'CAPTURED', journalId: 'sample-journal' });
    expect(f.tx.transaction.findFirst).toHaveBeenCalledWith({
      where: {
        organizationId,
        id: f.intent.transactionId,
        counterpartyOrganizationId: null,
        transactionType: 'WALLET_TOP_UP',
        status: 'SETTLED',
        sourceType: 'PAYMENT_INTENT',
        sourceReference: f.intent.id,
        grossAmountMinor: 2500n,
        netAmountMinor: 2500n,
        commissionAmountMinor: 0n,
        currency: 'IRR',
      },
      select: { id: true },
    });
    expect(f.tx.journal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId,
          transactionId: f.intent.transactionId,
          journalType: { in: ['WALLET_TOP_UP', 'REVERSAL'] },
        },
        take: 3,
      }),
    );
    await expect(f.request()).resolves.toStrictEqual(result);
    expect(f.credit).toHaveBeenCalledTimes(1);
    expect(f.tx.transaction.create).toHaveBeenCalledTimes(1);
    expect(f.tx.paymentIntent.update).toHaveBeenCalledTimes(1);
    expect(f.ledger.enqueue).toHaveBeenCalledTimes(1);
    expect(f.provider.authorize).not.toHaveBeenCalled();
    expect(f.provider.capture).not.toHaveBeenCalled();
    expect(f.provider.refund).not.toHaveBeenCalled();
  });
});

it.each([
  { createdByIssuer: null },
  { createdBySubject: null },
  { createdByIssuer: null, createdBySubject: null },
])('refuses incomplete durable identity %j', async (fields) => {
  const f = retry('purged', 'AUTHORIZED');
  Object.assign(f.intent, fields);
  await f.refused();
});

it('still requires the original request from the verified creator', async () => {
  await retry('expired', 'AUTHORIZED').refused(creator, '2501');
});

it.each([{ issuer: '' }, { subject: '' }, { userId: '' }, { authType: 'SERVICE' as const }])(
  'refuses an ambiguous caller %j',
  async (fields) => {
    const f = retry('purged', 'AUTHORIZED');
    // Even exact equality cannot turn an empty identity into proof.
    if (fields.issuer !== undefined) f.intent.createdByIssuer = fields.issuer;
    if (fields.subject !== undefined) f.intent.createdBySubject = fields.subject;
    await expect(f.request({ ...creator, ...fields })).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
    expect(f.tx.wallet.findUnique).not.toHaveBeenCalled();
    expect(f.tx.paymentIntent.findUnique).not.toHaveBeenCalled();
    expect(f.tx.idempotencyKey.create).not.toHaveBeenCalled();
    expect(f.provider.authorize).not.toHaveBeenCalled();
    expect(f.credit).not.toHaveBeenCalled();
  },
);

// Retain the real store's insert and the first completion inside the effect transaction.
function retainClaim(
  keys: ReturnType<typeof retry>['tx']['idempotencyKey'],
): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  keys.create.mockImplementationOnce(({ data }: { data: object }) => Object.assign(row, data));
  keys.create.mockRejectedValue({ code: 'P2002' });
  keys.updateMany.mockImplementationOnce(({ data }: { data: object }) => {
    Object.assign(row, data);
    return { count: 1 };
  });
  keys.updateMany.mockResolvedValue({ count: 0 });
  keys.findUnique.mockResolvedValue(row);
  return row;
}

function bearer(extra: Record<string, string> = {}): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    org_id: organizationId,
    org_ids: [organizationId],
    org_roles: [`${organizationId}:ORGANIZATION_ADMIN`],
    ...extra,
  };
  return `${encode({ alg: 'none' })}.${encode(claims)}.signature`;
}

it.each(responses)(
  'emits the exact web $receipt.status response and rebinds it on replay',
  async ({ receipt, proof, refreshedProof }) => {
    const capture = receipt.status === 'CAPTURED';
    const f = retry(
      'purged',
      capture ? 'AUTHORIZED' : 'FAILED',
      defaultTerms,
      receipt.journalId ?? 'sample-journal',
    );
    f.intent.id = 'PAY_00000000000000000000000001';
    if (capture) f.intent.providerReference = 'mock_' + f.intent.id;
    const row = retainClaim(f.tx.idempotencyKey);
    const ids = jest.requireActual<typeof Ulid>('ulid');
    const transactionId = jest.spyOn(ids, 'ulid').mockReturnValueOnce('00000000000000000000000002');
    try {
      await expect(f.request(creator, '2500', undefined, bearer())).resolves.toStrictEqual({
        ...receipt,
        receiptProof: proof,
      });
      const replay = () => f.request(creator, '2500', undefined, bearer({ jti: 'refresh' }));
      // A refreshed credential must never re-sign a substituted historical result.
      expect(row.responseBody).toStrictEqual(receipt);
      f.tx.idempotencyKey.findUnique.mockResolvedValueOnce({
        ...row,
        responseBody: capture
          ? { ...receipt, journalId: 'JRN_00000000000000000000000004' }
          : { ...receipt, failureReason: 'NOT_PERMITTED' },
      });
      await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      await expect(replay()).resolves.toStrictEqual({
        ...receipt,
        receiptProof: refreshedProof,
      });
    } finally {
      transactionId.mockRestore();
    }
    expect(refreshedProof).not.toBe(proof);
    expect(row.responseBody).toStrictEqual(receipt);
    expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(f.credit).toHaveBeenCalledTimes(capture ? 1 : 0);
  },
);

it('rejects a missing bearer before claiming or crediting a top-up', async () => {
  const f = retry('purged', 'AUTHORIZED');
  await expect(f.request(creator, '2500', undefined, '')).rejects.toMatchObject({
    code: 'UNAUTHENTICATED',
  });
  expect(f.tx.idempotencyKey.create).not.toHaveBeenCalled();
  expect(f.credit).not.toHaveBeenCalled();
});

it.each(['AUTHORIZED', 'FAILED'] as const)(
  'reissues proof without changing the historical %s outcome after refresh',
  async (status) => {
    const f = retry('purged', status);
    const row = retainClaim(f.tx.idempotencyKey);
    const { receiptProof, ...historical } = await f.request();
    expect(receiptProof).toMatch(/^[0-9a-f]{64}$/);
    expect(row.responseBody).toStrictEqual(historical);
    const refreshed = await f.request(creator, '2500', undefined, 'refreshed-access');
    expect(refreshed).toStrictEqual({
      ...historical,
      receiptProof: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(refreshed.receiptProof).not.toBe(receiptProof);
    expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(f.credit).toHaveBeenCalledTimes(status === 'AUTHORIZED' ? 1 : 0);
    expect(f.provider.capture).not.toHaveBeenCalled();
  },
);

it.each([{ name: 'other' }, { simulated: false }])(
  'rejects an active decline if the injected provider changes %j',
  async (change) => {
    const f = retry('purged', 'FAILED');
    const keys = f.tx.idempotencyKey;
    retainClaim(keys);
    await expect(f.request()).resolves.toMatchObject({ status: 'FAILED', provider: 'mock' });
    Object.assign(f.provider, change);
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(keys.updateMany).toHaveBeenCalledTimes(1);
    expect(keys.deleteMany).not.toHaveBeenCalled();
    expect(f.tx.transaction.create).not.toHaveBeenCalled();
    expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
    expect(f.provider.authorize).not.toHaveBeenCalled();
    expect(f.provider.capture).not.toHaveBeenCalled();
    expect(f.provider.refund).not.toHaveBeenCalled();
  },
);

it('rechecks a genuine decline on every active replay without replacing the receipt', async () => {
  const f = retry('purged', 'FAILED');
  const keys = f.tx.idempotencyKey;
  retainClaim(keys);
  const first = await f.request();
  expect(first).toStrictEqual({
    receiptProof: expect.stringMatching(/^[0-9a-f]{64}$/),
    paymentIntentId: f.intent.id,
    amountMinor: '2500',
    currency: 'IRR',
    provider: 'mock',
    simulated: true,
    status: 'FAILED',
    transactionId: null,
    journalId: null,
    balances: null,
    failureReason: 'INSUFFICIENT_FUNDS',
  });
  await expect(f.request()).resolves.toStrictEqual(first);
  f.tx.transaction.findFirst.mockResolvedValue({ id: 'conflicting-transaction' });
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(keys.updateMany).toHaveBeenCalledTimes(1);
  expect(keys.deleteMany).not.toHaveBeenCalled();
  expect(f.credit).not.toHaveBeenCalled();
  expect(f.provider.authorize).not.toHaveBeenCalled();
  expect(f.provider.capture).not.toHaveBeenCalled();
  expect(f.provider.refund).not.toHaveBeenCalled();
});

it('binds a captured top-up to its original balances across later wallet activity', async () => {
  const f = retry('purged', 'AUTHORIZED');
  const keys = f.tx.idempotencyKey;
  const row = retainClaim(keys);
  const first = await f.request();
  expect(first).toMatchObject({ status: 'CAPTURED', balances: { ledgerBalanceMinor: '2500' } });
  const { receiptProof, ...historical } = first;
  expect(receiptProof).toMatch(/^[0-9a-f]{64}$/);
  expect(row.responseBody).toStrictEqual(historical);
  Object.assign(f.wallet, { ledgerBalanceMinor: 999999n, availableBalanceMinor: 999999n });
  await expect(f.request()).resolves.toStrictEqual(first);

  await expect(f.request({ ...creator, subject: 'different-subject' })).rejects.toMatchObject({
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
  // Removing the binding must not open a legacy fallback.
  keys.findUnique.mockResolvedValueOnce({ ...row, claimToken: null });
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });

  // Both replacements balance, and one even agrees with the current wallet.
  for (const value of ['10', '999999']) {
    keys.findUnique.mockResolvedValueOnce({
      ...row,
      responseBody: {
        ...historical,
        balances: {
          ledgerBalanceMinor: value,
          pendingBalanceMinor: '0',
          availableBalanceMinor: value,
        },
      },
    });
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  }
  await expect(f.request()).resolves.toStrictEqual(first);
  expect(f.credit).toHaveBeenCalledTimes(1);
  expect(f.ledger.enqueue).toHaveBeenCalledTimes(1);
  expect(keys.updateMany).toHaveBeenCalledTimes(1);
  expect(keys.deleteMany).not.toHaveBeenCalled();
  expect(f.provider.authorize).not.toHaveBeenCalled();
  expect(f.provider.capture).not.toHaveBeenCalled();
});

const simulated = { simulated: true, providerReference: 'mock_sample-intent' };

const operatorAttempt = {
  ...simulated,
  ...defaultTerms,
  paymentIntentId: 'sample-intent',
  idempotencyKey: key + ':refund',
};

const refundKey = 'sample-refund-key';
const refundReason = 'sample refund';

function refundRetry(outcome: 'REFUNDED' | 'FAILED', terms = defaultTerms) {
  const f = retry('purged', 'CAPTURED', terms);
  Object.assign(f.intent, simulated);
  const controller = new PaymentController(f.payments, f.store);
  const keys = f.tx.idempotencyKey;
  const row = retainClaim(keys);
  const balance = terms.amountMinor + 10n;
  const before = { ...balances, ledgerBalanceMinor: balance, availableBalanceMinor: balance };
  const after = { ...balances, ledgerBalanceMinor: 10n, availableBalanceMinor: 10n };
  Object.assign(f.wallet, before);
  const hold = {
    id: 'sample-hold',
    organizationId,
    walletId,
    ...terms,
    reference: f.intent.id,
    referenceType: 'PAYMENT_REFUND',
    status: 'ACTIVE',
  };
  f.tx.walletHold.findUnique.mockResolvedValue(hold);
  f.tx.walletHold.findFirst.mockResolvedValue(hold);
  jest.spyOn(f.repository, 'isHoldFunded').mockResolvedValue(true);
  jest.spyOn(f.repository, 'recomputeFromLedger').mockResolvedValue(after);
  const place = jest.spyOn(f.wallets, 'placeHold').mockResolvedValue({
    holdId: hold.id,
    journalId: 'hold-journal',
    balances: after,
    replayed: false,
  });
  const release = jest.spyOn(f.wallets, 'refundHold').mockResolvedValue({
    journalId: 'release-journal',
    amountMinor: f.intent.amountMinor,
    balances: before,
  });
  f.provider.refund.mockResolvedValue({ ...operatorAttempt, ...terms, outcome });
  f.ledger.reverse.mockImplementation(async (_tx: unknown, _id: string, reason: string) => {
    f.reversal.reversalReason = reason;
    return { id: f.reversal.id };
  });
  const request = (actor = creator, reason = refundReason) =>
    runWithContext({ ...actor, roles: ['SYSTEM_ADMIN'] }, () =>
      controller.refund(f.intent.id, refundKey, { reason }),
    );
  const once = (): void => {
    expect(place).toHaveBeenCalledTimes(1);
    expect(f.provider.refund).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(f.ledger.enqueue).toHaveBeenCalledTimes(1);
    expect(f.ledger.reverse).toHaveBeenCalledTimes(outcome === 'REFUNDED' ? 1 : 0);
  };
  return { ...f, request, once, keys, row, place, release, hold, before };
}

// Bind only the placeholder to the generated intent. Preserve malformed and
// crossed references so that each bad reply exercises its own rejection path.
function topUpReply(reply: unknown) {
  return async ({ paymentIntentId }: { paymentIntentId: string }): Promise<unknown> =>
    reply &&
    typeof reply === 'object' &&
    'providerReference' in reply &&
    reply.providerReference === simulated.providerReference
      ? { ...reply, providerReference: `mock_${paymentIntentId}` }
      : reply;
}

function freshTopUp(mock = new MockPaymentProvider()): ReturnType<typeof retry> {
  const f = retry('purged', 'CREATED');
  f.tx.paymentIntent.findUnique.mockResolvedValueOnce(null);
  f.provider.authorize.mockImplementation(mock.authorize.bind(mock));
  f.provider.capture.mockImplementation(mock.capture.bind(mock));
  f.provider.refund.mockImplementation(mock.refund.bind(mock));
  return f;
}

describe('lost fixture capture reply', () => {
  const checkKey = 'sub_00000000000000000000000002';

  async function lostReply() {
    const f = retry('purged', 'CREATED');
    Object.assign(f.intent, { createdAt: new Date(0) });
    f.tx.paymentIntent.findUnique.mockResolvedValueOnce(null);
    const fixture = new MockPaymentProvider(0, new MockPaymentProviderFixtureStore());
    const capture = fixture.capture.bind(fixture);
    jest.spyOn(fixture, 'capture').mockImplementationOnce(async (input) => {
      const result = await capture(input);
      expect(result.outcome).toBe('CAPTURED');
      throw new Error('lost fixture reply');
    });
    const refund = jest.spyOn(fixture, 'refund');
    const payments = new PaymentService(
      f.prisma,
      f.ledger as unknown as LedgerService,
      f.wallets,
      f.repository,
      fixture,
      f.reconciliation as unknown as PaymentReconciliationRepository,
      { ...f.env, NODE_ENV: 'test', ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS: 1000 },
    );
    const controller = new WalletController(f.wallets, payments, f.store);
    const submit = () =>
      runWithContext(creator, () =>
        controller.topUp(
          walletId,
          key,
          { amountMinor: '2500', instrument: undefined },
          'Bearer sample-access',
        ),
      );
    await expect(submit()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.intent).toMatchObject({
      status: 'AUTHORIZED',
      failureReason: null,
      transactionId: null,
    });
    expect(f.credit).not.toHaveBeenCalled();
    const reconcile = () =>
      runWithContext(
        createSystemContext({ organizationId, correlationId: 'sample-recovery' }),
        () =>
          payments.reconcileFixtureTopUp({
            organizationId,
            paymentIntentId: f.intent.id,
            providerReference: f.intent.providerReference,
          }),
      );
    const refundCapture = async (): Promise<void> => {
      await fixture.refund({
        paymentIntentId: f.intent.id,
        providerReference: f.intent.providerReference!,
        idempotencyKey: key + ':uncredited',
        amountMinor: f.intent.amountMinor,
        currency: f.intent.currency,
        reason: 'fixture refund',
      });
    };
    const history = new PaymentController(payments, f.store);
    const recheck = (idempotencyKey = checkKey) =>
      runWithContext(creator, () => history.recheck(f.intent.id, idempotencyKey, { walletId }));
    return { ...f, recovery: payments, recheck, submit, reconcile, fixture, refund, refundCapture };
  }

  describe('POST /v1/payment-intents/:id/recheck', () => {
    let app: INestApplication<Server>;
    let f: Awaited<ReturnType<typeof lostReply>>;
    let caller = creator;
    const payment = () => `/v1/payment-intents/${f.intent.id}`;
    const post = (id = f.intent.id) =>
      request(app.getHttpServer()).post(`/v1/payment-intents/${id}/recheck`);
    const recheck = () => post().set('Idempotency-Key', checkKey).send({ walletId });

    beforeEach(async () => {
      f = await lostReply();
      caller = creator;
      const moduleRef = await Test.createTestingModule({
        controllers: [PaymentController],
        providers: [
          RolesGuard,
          { provide: PaymentService, useValue: f.recovery },
          { provide: IdempotencyStore, useValue: f.store },
        ],
      }).compile();
      app = moduleRef.createNestApplication();
      app.enableVersioning({ type: VersioningType.URI });
      app.use((_req: Request, _res: Response, next: NextFunction) => runWithContext(caller, next));
      app.useGlobalGuards(app.get(RolesGuard));
      app.useGlobalFilters(
        new AllExceptionsFilter({
          error: jest.fn(),
          warn: jest.fn(),
          debug: jest.fn(),
        } as unknown as Logger),
      );
      await app.init();
    });

    afterEach(async () => {
      await app.close();
    });

    it.each(['ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN'] as const)(
      'lets the original %s check by saved ID, then verifies posted evidence on duplicate',
      async (role) => {
        caller = { ...creator, roles: [role] };
        const status = jest.spyOn(f.fixture, 'getStatus');
        const saved = retainClaim(f.tx.idempotencyKey);
        const read = await request(app.getHttpServer()).get(payment()).expect(200);
        expect(read.body).toMatchObject({
          status: 'AUTHORIZED',
          canRecheck: true,
          creditJournal: null,
        });
        expect(read.headers['cache-control']).toBe('private, no-store');
        expect(read.text).not.toContain(key);
        expect(read.text).not.toContain(creator.subject);
        expect(status).not.toHaveBeenCalled();
        const acknowledgement = { paymentIntentId: f.intent.id, simulated: true };
        await recheck().expect(200, acknowledgement);
        expect(saved.responseBody).toEqual(acknowledgement);
        await recheck().expect(200, acknowledgement);
        const updated = await request(app.getHttpServer()).get(payment()).expect(200);
        expect(updated.body).not.toHaveProperty('canRecheck');
        expect(updated.body).toMatchObject({
          status: 'CAPTURED',
          transactionId: f.intent.transactionId,
          creditJournal: 'POSTED',
          refundJournal: null,
        });
        f.tx.journal.findMany.mockResolvedValueOnce([]);
        const unverified = await request(app.getHttpServer()).get(payment()).expect(200);
        expect(unverified.body).toMatchObject({ status: 'CAPTURED', creditJournal: 'UNVERIFIED' });
        expect(unverified.body).not.toHaveProperty('journalId');
        caller = { ...creator, subject: 'another-user' };
        await recheck().expect(403);
        caller = creator;
        f.tx.journal.findMany.mockResolvedValueOnce([]);
        await recheck().expect(500);
        expect(status).toHaveBeenCalledTimes(1);
        expect(f.credit).toHaveBeenCalledTimes(1);
        expect(f.tx.transaction.create).toHaveBeenCalledTimes(1);
        expect(f.fixture.capture).toHaveBeenCalledTimes(1);
        expect(f.refund).not.toHaveBeenCalled();
      },
    );

    it('requires the same tenant, issuer, subject, wallet and role before any claim or lookup', async () => {
      const run = jest.spyOn(f.store, 'run');
      const status = jest.spyOn(f.fixture, 'getStatus');
      for (const mismatch of [{ subject: 'other' }, { issuer: 'other' }]) {
        caller = { ...creator, ...mismatch };
        const read = await request(app.getHttpServer()).get(payment()).expect(200);
        expect(read.body).not.toHaveProperty('canRecheck');
        await recheck().expect(403);
      }
      caller = { ...creator, organizationId: 'ORG_2', organizationIds: ['ORG_2'] };
      await recheck().expect(404);
      caller = { ...creator, roles: ['AUDITOR', 'ORGANIZATION_ADMIN'] };
      await recheck().expect(403);
      caller = { ...creator, roles: ['AUDITOR'] };
      await recheck().expect(403);
      caller = creator;
      await post()
        .set('Idempotency-Key', checkKey)
        .send({ walletId: 'WLT_00000000000000000000000002' })
        .expect(403);
      await post().send({ walletId }).expect(400);
      await post('invalid').set('Idempotency-Key', checkKey).send({ walletId }).expect(400);
      await post()
        .set('Idempotency-Key', checkKey)
        .send({ walletId, amountMinor: '2500' })
        .expect(400);
      expect(run).not.toHaveBeenCalled();
      expect(status).not.toHaveBeenCalled();
      expect(f.credit).not.toHaveBeenCalled();
    });

    it.each([
      { createdAt: new Date(1), authorizedAt: new Date(0) },
      { createdAt: new Date(0), authorizedAt: new Date('2100-01-01T00:00:00Z') },
    ])('refuses an impossible authorization chronology %j before any claim', async (dates) => {
      Object.assign(f.intent, dates);
      const run = jest.spyOn(f.store, 'run');
      const status = jest.spyOn(f.fixture, 'getStatus');
      const read = await request(app.getHttpServer()).get(payment()).expect(200);
      expect(read.body).not.toHaveProperty('canRecheck');
      await recheck().expect(422);
      expect(run).not.toHaveBeenCalled();
      expect(status).not.toHaveBeenCalled();
      expect(f.credit).not.toHaveBeenCalled();
      expect(f.tx.transaction.create).not.toHaveBeenCalled();
    });

    it('leaves unavailable evidence unresolved and independently reconcilable', async () => {
      jest
        .spyOn(f.fixture, 'getStatus')
        .mockResolvedValueOnce('UNKNOWN')
        .mockRejectedValueOnce(new Error('offline'));
      await recheck().expect(422);
      await expect(f.recheck()).rejects.toMatchObject(unresolvedTopUp);
      expect(f.intent.status).toBe('AUTHORIZED');
      expect(f.credit).not.toHaveBeenCalled();
      expect(f.tx.transaction.create).not.toHaveBeenCalled();
      expect(f.refund).not.toHaveBeenCalled();
      await expect(f.reconcile()).resolves.toMatchObject({ status: 'CAPTURED' });
      expect(f.credit).toHaveBeenCalledTimes(1);
      expect(f.fixture.capture).toHaveBeenCalledTimes(1);
    });
  });

  it('refuses a conflicting authorization time under lock before crediting', async () => {
    const f = await lostReply();
    const conflictingIntent: typeof f.intent & Pick<PaymentIntent, 'createdAt' | 'authorizedAt'> = {
      ...f.intent,
      createdAt: new Date(1),
      authorizedAt: new Date(0),
    };
    f.tx.paymentIntent.findUniqueOrThrow.mockResolvedValueOnce(conflictingIntent);
    await expect(f.recheck()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.tx.transaction.create).not.toHaveBeenCalled();
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.refund).not.toHaveBeenCalled();
  });

  it('checks the creator again under lock before posting from history', async () => {
    const f = await lostReply();
    f.tx.paymentIntent.findUniqueOrThrow.mockResolvedValueOnce({
      ...f.intent,
      createdBySubject: 'other',
    });
    await expect(f.recheck()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(f.tx.transaction.create).not.toHaveBeenCalled();
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
  });

  it('cannot acknowledge a history recheck when the posting proof is missing', async () => {
    const f = await lostReply();
    f.tx.journal.findMany.mockResolvedValueOnce([]);
    await expect(f.recheck()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.intent).toMatchObject({ status: 'AUTHORIZED', transactionId: null });
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.refund).not.toHaveBeenCalled();
    await expect(f.reconcile()).resolves.toMatchObject({ status: 'CAPTURED' });
    expect(f.fixture.capture).toHaveBeenCalledTimes(1);
  });

  it('uses the single posted credit when reconciliation wins during a history recheck', async () => {
    const f = await lostReply();
    jest.spyOn(f.fixture, 'getStatus').mockImplementationOnce(async () => {
      await f.reconcile();
      return 'CAPTURED';
    });
    const acknowledgement = { paymentIntentId: f.intent.id, simulated: true };
    await expect(f.recheck()).resolves.toEqual(acknowledgement);
    await expect(f.recheck('sub_00000000000000000000000003')).resolves.toEqual(acknowledgement);
    expect(f.tx.transaction.create).toHaveBeenCalledTimes(1);
    expect(f.tx.transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ createdBy: PAYMENT_RECONCILER }) }),
    );
    expect(f.credit).toHaveBeenCalledTimes(1);
    expect(f.fixture.capture).toHaveBeenCalledTimes(1);
    expect(f.refund).not.toHaveBeenCalled();
  });

  it.each(['owner', 'system'])('rechecks the locked result when %s wins', async (winner) => {
    const f = await lostReply();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const status = f.fixture.getStatus.bind(f.fixture);
    jest.spyOn(f.fixture, 'getStatus').mockImplementationOnce(async (reference) => {
      started();
      await wait;
      return status(reference);
    });
    // Both observed the interrupted attempt. Delay one result until after the first commit.
    const late = winner === 'owner' ? f.reconcile() : f.submit();
    await Promise.race([ready, late]);
    const first = await (winner === 'owner' ? f.submit() : f.reconcile());
    release();
    const second = await late;
    expect(f.fixture.getStatus).toHaveBeenCalledTimes(2);
    expect(first).toMatchObject({
      status: 'CAPTURED',
      transactionId: expect.any(String),
      journalId: expect.any(String),
    });
    expect(second).toMatchObject({
      status: 'CAPTURED',
      transactionId: first.transactionId,
      journalId: first.journalId,
    });
    expect(f.credit).toHaveBeenCalledTimes(1);
    expect(f.tx.transaction.create).toHaveBeenCalledTimes(1);
    expect(f.tx.transaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId,
          sourceReference: f.intent.id,
          createdBy: winner === 'owner' ? creator.userId : PAYMENT_RECONCILER,
        }),
      }),
    );
    expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(
      f.ledger.enqueue.mock.calls.filter(
        ([, event]) => event.eventName === ECONOMIC_EVENTS.PAYMENT_COMPLETED,
      ),
    ).toHaveLength(1);
    expect(f.fixture.capture).toHaveBeenCalledTimes(1);
    expect(f.refund).not.toHaveBeenCalled();
  });

  it('keeps the original owner receipt available after a standalone reconciliation', async () => {
    const f = await lostReply();
    const lookup = jest.spyOn(f.fixture, 'getStatus');
    const recovered = await f.reconcile();
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    await expect(f.submit()).resolves.toMatchObject({
      paymentIntentId: recovered.paymentIntentId,
      transactionId: recovered.transactionId,
      journalId: recovered.journalId,
      status: 'CAPTURED',
    });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(f.credit).toHaveBeenCalledTimes(1);
    expect(f.fixture.capture).toHaveBeenCalledTimes(1);
    expect(f.refund).not.toHaveBeenCalled();
  });

  it('refuses a stale positive status if the provider recorded a refund before the lock', async () => {
    const f = await lostReply();
    const status = f.fixture.getStatus.bind(f.fixture);
    jest.spyOn(f.fixture, 'getStatus').mockImplementationOnce(async (reference) => {
      const observed = await status(reference);
      await f.refundCapture();
      return observed;
    });
    await expect(f.submit()).rejects.toMatchObject(unresolvedTopUp);
    expect(await status(f.intent.providerReference!)).toBe('REFUNDED');
    await expect(f.reconcile()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.tx.transaction.create).not.toHaveBeenCalled();
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.refund).toHaveBeenCalledTimes(1);
  });

  it.each(['owner', 'system'])(
    'blocks %s recovery if refunded during the wallet lock wait',
    async (caller) => {
      const f = await lostReply();
      f.lock.mockImplementationOnce(async () => {
        await f.refundCapture();
        return [f.wallet];
      });
      await expect(caller === 'owner' ? f.submit() : f.reconcile()).rejects.toMatchObject(
        unresolvedTopUp,
      );
      expect(f.intent).toMatchObject({ status: 'AUTHORIZED', transactionId: null });
      expect(f.tx.transaction.create).not.toHaveBeenCalled();
      expect(f.credit).not.toHaveBeenCalled();
      expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(f.refund).toHaveBeenCalledTimes(1);
    },
  );

  it('aborts recovery if a refund arrives while saving the owner answer', async () => {
    const f = await lostReply();
    f.tx.idempotencyKey.updateMany.mockImplementationOnce(async () => {
      await f.refundCapture();
      return { count: 1 };
    });
    await expect(f.submit()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.intent).toMatchObject({ status: 'AUTHORIZED', transactionId: null, capturedAt: null });
    await expect(f.reconcile()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.refund).toHaveBeenCalledTimes(1);
  });

  it('refuses a stale callback during the read of an already posted credit', async () => {
    const f = await lostReply();
    const posted = await f.submit();
    f.lock.mockImplementationOnce(async () => {
      await f.refundCapture();
      return [f.wallet];
    });
    await expect(f.reconcile()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.intent).toMatchObject({ status: 'CAPTURED', transactionId: posted.transactionId });
    expect(f.credit).toHaveBeenCalledTimes(1);
    expect(f.refund).toHaveBeenCalledTimes(1);
  });

  it('rejects a changed creator between provider verification and the row lock', async () => {
    const f = await lostReply();
    const status = f.fixture.getStatus.bind(f.fixture);
    jest.spyOn(f.fixture, 'getStatus').mockImplementationOnce(async (reference) => {
      const result = await status(reference);
      f.intent.createdBySubject = 'other';
      return result;
    });
    await expect(f.reconcile()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.tx.transaction.create).not.toHaveBeenCalled();
    expect(f.refund).not.toHaveBeenCalled();
  });

  it('refuses another posting when an AUTHORIZED intent already has a source transaction', async () => {
    const f = await lostReply();
    f.tx.transaction.findFirst.mockResolvedValueOnce({ id: 'stray-transaction' });
    await expect(f.reconcile()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.tx.transaction.findFirst).toHaveBeenCalledWith({
      where: { organizationId, sourceType: 'PAYMENT_INTENT', sourceReference: f.intent.id },
      select: { id: true },
    });
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.tx.transaction.create).not.toHaveBeenCalled();
    expect(f.refund).not.toHaveBeenCalled();
  });

  it('does not consume the owner retry or post until a status lookup confirms the capture', async () => {
    const f = await lostReply();
    jest
      .spyOn(f.fixture, 'getStatus')
      .mockResolvedValueOnce('UNKNOWN')
      .mockRejectedValueOnce(new Error('private fixture detail'));
    await expect(f.submit()).rejects.toMatchObject(unresolvedTopUp);
    await expect(f.reconcile()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.intent).toMatchObject({ status: 'AUTHORIZED', transactionId: null });
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.tx.transaction.create).not.toHaveBeenCalled();

    const receipt = await f.submit();
    await expect(f.reconcile()).resolves.toMatchObject({
      status: 'CAPTURED',
      transactionId: receipt.transactionId,
      journalId: receipt.journalId,
    });
    expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(f.credit).toHaveBeenCalledTimes(1);
    expect(f.fixture.capture).toHaveBeenCalledTimes(1);
    expect(f.refund).not.toHaveBeenCalled();
  });

  it('leaves a rolled-back posting recoverable without starting a refund', async () => {
    const f = await lostReply();
    f.credit.mockRejectedValueOnce(new Error('synthetic unavailable ledger'));
    await expect(f.submit()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.intent).toMatchObject({ status: 'AUTHORIZED', transactionId: null });
    await expect(f.reconcile()).resolves.toMatchObject({ status: 'CAPTURED' });
    expect(f.fixture.capture).toHaveBeenCalledTimes(1);
    expect(f.refund).not.toHaveBeenCalled();
  });
});

function expectPendingTopUp(f: ReturnType<typeof retry>, authorized: boolean, suffix = ''): void {
  expect(f.intent).toMatchObject({
    organizationId,
    status: authorized ? 'AUTHORIZED' : 'CREATED',
    transactionId: null,
    failureReason: null,
  });
  if (authorized) {
    expect(f.intent).toMatchObject({ providerReference: `mock_${f.intent.id}${suffix}` });
  } else {
    expect(f.intent.providerReference).toBeNull();
    expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
  }
  expect(f.tx.paymentIntent.create).toHaveBeenCalledTimes(1);
  expect(f.provider.authorize).toHaveBeenCalledTimes(1);
  expect(f.provider.capture).toHaveBeenCalledTimes(authorized ? 1 : 0);
  expect(f.provider.refund).not.toHaveBeenCalled();
  expect(f.tx.transaction.create).not.toHaveBeenCalled();
  expect(f.credit).not.toHaveBeenCalled();
  expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
  expect(f.ledger.enqueue.mock.calls.map(([, event]) => event.eventName)).toEqual(
    authorized ? ['PAYMENT_AUTHORIZED'] : [],
  );
}

describe.each(['authorize', 'capture'] as const)('top-up %s', (stage) => {
  const authorized = stage === 'capture';
  const decline = authorized ? 'fail-capture:ISSUER_TIMEOUT' : 'fail:INSUFFICIENT_FUNDS';

  it.each([
    { amountMinor: 500n },
    { currency: 'USD' },
    { organizationId: 'other-tenant' },
    { walletId: 'other-wallet' },
    { provider: 'substitute' },
    { simulated: false },
    { providerReference: 'mock_other' },
    { status: 'CAPTURED' },
    { failureReason: 'CAPTURED_REFUND_UNKNOWN' },
    { transactionId: 'existing-credit' },
    { capturedAt: new Date(0) },
  ])('refuses a persisted mismatch on decline %p', async (change) => {
    const f = freshTopUp();
    const respond = f.provider[stage].getMockImplementation()!;
    f.provider[stage].mockImplementationOnce(async (...args: unknown[]) => {
      const reply = await respond(...args);
      Object.assign(f.intent, change);
      return reply;
    });
    await expect(f.request(creator, '50', decline)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(f.intent).toMatchObject(change);
    expect(f.tx.paymentIntent.update).toHaveBeenCalledTimes(authorized ? 1 : 0);
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).toHaveBeenCalledTimes(authorized ? 1 : 0);
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.provider.refund).not.toHaveBeenCalled();
  });

  it.each([
    { amountMinor: 500n },
    { organizationId: 'other-tenant' },
    { walletId: 'other-wallet' },
    { currency: 'USD' },
    { provider: 'substitute' },
    { simulated: false },
    { providerReference: 'mock_other' },
    { transactionId: 'existing-credit' },
    { status: 'AUTHORIZED' },
    { failureReason: 'OTHER' },
    { failedAt: null },
  ])('rolls back a contradictory FAILED update %p', async (change) => {
    const f = freshTopUp();
    const update = f.tx.paymentIntent.update.getMockImplementation()!;
    f.tx.paymentIntent.update.mockImplementation(async (args) => {
      const row = await update(args);
      return row.status === 'FAILED' ? Object.assign(row, change) : row;
    });
    await expect(f.request(creator, '50', decline)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(f.intent).toMatchObject({
      status: authorized ? 'AUTHORIZED' : 'CREATED',
      amountMinor: 50n,
      failedAt: null,
      transactionId: null,
      failureReason: null,
    });
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).toHaveBeenCalledTimes(authorized ? 1 : 0);
  });

  it('rolls back a decline when a credit names the intent without a back-link', async () => {
    const f = freshTopUp();
    f.tx.transaction.findFirst.mockResolvedValue({ id: 'existing-credit' });
    await expect(f.request(creator, '50', decline)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(f.tx.transaction.findFirst).toHaveBeenCalledWith({
      where: { organizationId, sourceType: 'PAYMENT_INTENT', sourceReference: f.intent.id },
      select: { id: true },
    });
    expect(f.intent.status).toBe(authorized ? 'AUTHORIZED' : 'CREATED');
    expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).toHaveBeenCalledTimes(authorized ? 1 : 0);
  });

  const outcome = authorized ? 'CAPTURED' : 'AUTHORIZED';
  const success = { ...simulated, outcome };
  const failed = { ...simulated, outcome: 'FAILED' };
  const mismatch = { providerReference: 'mock_pay_other' };

  it.each([
    { label: 'missing reply', reply: undefined },
    { label: 'null reply', reply: null },
    { label: 'missing outcome', reply: simulated },
    { label: 'unknown outcome', reply: { ...simulated, outcome: 'UNKNOWN' } },
    {
      label: 'wrong stage',
      reply: { ...simulated, outcome: authorized ? 'AUTHORIZED' : 'CAPTURED' },
    },
    {
      label: 'missing simulation flag',
      reply: { outcome, providerReference: simulated.providerReference },
    },
    { label: 'string simulation flag', reply: { ...success, simulated: 'true' } },
    { label: 'nonsimulated success', reply: { ...success, simulated: false } },
    { label: 'nonsimulated decline', reply: { ...failed, simulated: false } },
    { label: 'missing reference', reply: { simulated: true, outcome } },
    { label: 'numeric reference', reply: { ...success, providerReference: 42 } },
    { label: 'blank reference', reply: { ...failed, providerReference: ' ' } },
    { label: 'contradictory success', reply: { ...success, failureCode: 'NOT_PERMITTED' } },
    { label: 'unexpected decline', reply: { ...failed, failureCode: 'NOT_PERMITTED' } },
    { label: 'unexplained decline', reply: failed },
    { label: 'malformed decline', reply: { ...failed, failureCode: [] } },
    { label: 'internal recovery code', reply: { ...failed, failureCode: CAPTURED_NOT_CREDITED } },
    { label: 'mismatched success', reply: { ...success, ...mismatch } },
    { label: 'mismatched decline', reply: { ...failed, ...mismatch } },
  ])('preserves the reservation through retry on $label', async ({ reply }) => {
    const f = freshTopUp();
    f.provider[stage].mockImplementation(topUpReply(reply));
    await expect(f.request()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: authorized ? 'Inconsistent capture response' : 'Inconsistent authorization response',
    });
    await expect(f.request()).rejects.toMatchObject(unresolvedTopUp);
    expectPendingTopUp(f, authorized);
  });

  it('rejects a provider identity change during the call', async () => {
    const f = freshTopUp();
    f.provider[stage].mockImplementationOnce(async () => {
      f.provider.name = 'substitute';
      return { ...success, providerReference: `mock_${f.intent.id}` };
    });
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expectPendingTopUp(f, authorized);
  });

  const instrument = authorized ? 'fail-capture:ISSUER_TIMEOUT' : 'fail:INSUFFICIENT_FUNDS';
  const suffix = authorized ? `_${instrument}` : '';
  it.each([
    { label: 'false success', reply: success },
    { label: 'missing failure code', reply: failed },
    { label: 'wrong failure code', reply: { ...failed, failureCode: 'NOT_PERMITTED' } },
  ])('leaves a matching reference unconfirmed on $label', async ({ reply }) => {
    const f = freshTopUp();
    f.provider[stage].mockImplementationOnce(async () => ({
      ...reply,
      providerReference: `mock_${f.intent.id}${suffix}`,
    }));
    const request = () => f.request(creator, '2500', instrument);
    await expect(request()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: authorized ? 'Inconsistent capture response' : 'Inconsistent authorization response',
    });
    await expect(request()).rejects.toMatchObject(unresolvedTopUp);
    expectPendingTopUp(f, authorized, suffix);
  });
});

it.each([
  { outcome: 'AUTHORIZED', suffix: '_fail-refund:NOT_PERMITTED' },
  { outcome: 'FAILED', suffix: '' },
])('rejects a changed or missing directive on $outcome', async ({ outcome, suffix }) => {
  const f = freshTopUp();
  const instrument = 'fail-refund:ISSUER_TIMEOUT';
  f.provider.authorize.mockImplementation(
    async ({ paymentIntentId }: { paymentIntentId: string }) => ({
      simulated: true,
      outcome,
      providerReference: `mock_${paymentIntentId}${suffix}`,
    }),
  );
  const request = () => f.request(creator, '2500', instrument);
  await expect(request()).rejects.toMatchObject({
    code: 'INTERNAL_ERROR',
    message: 'Inconsistent authorization response',
  });
  await expect(request()).rejects.toMatchObject(unresolvedTopUp);
  expectPendingTopUp(f, false);
});

it.each([{ name: 'substitute' }, { simulated: false }, { simulated: 'true' }])(
  'refuses a substituted provider before reservation %p',
  async (identity) => {
    const f = freshTopUp();
    Object.assign(f.provider, identity);
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.tx.paymentIntent.create).not.toHaveBeenCalled();
    expect(f.provider.authorize).not.toHaveBeenCalled();
    expect(f.provider.capture).not.toHaveBeenCalled();
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
  },
);

it.each([
  { providerReference: 'different-reference' },
  { status: 'CREATED', providerReference: null },
])('checks the locked authorization reference before credit or compensation %#', async (change) => {
  const f = freshTopUp();
  f.provider.capture.mockImplementationOnce(async () => {
    Object.assign(f.intent, change);
    return { ...simulated, providerReference: `mock_${f.intent.id}`, outcome: 'CAPTURED' };
  });
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.tx.transaction.create).not.toHaveBeenCalled();
  expect(f.credit).not.toHaveBeenCalled();
  expect(f.provider.refund).not.toHaveBeenCalled();
  expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
});

it.each([
  { instrument: undefined, reason: null, events: ['PAYMENT_AUTHORIZED', 'PAYMENT_COMPLETED'] },
  {
    instrument: 'fail:INSUFFICIENT_FUNDS',
    reason: 'INSUFFICIENT_FUNDS',
    events: ['PAYMENT_FAILED'],
  },
  {
    instrument: 'fail-capture:ISSUER_TIMEOUT',
    reason: 'ISSUER_TIMEOUT',
    events: ['PAYMENT_AUTHORIZED', 'PAYMENT_FAILED'],
  },
])('honors the actual simulated provider for %p', async ({ instrument, reason, events }) => {
  const f = freshTopUp();
  const result = await f.request(creator, '2500', instrument);
  expect(result).toMatchObject({
    status: reason ? 'FAILED' : 'CAPTURED',
    amountMinor: '2500',
    currency: 'IRR',
    simulated: true,
    provider: 'mock',
    ...(reason ? { failureReason: reason } : {}),
  });
  expect(f.intent.failureReason).toBe(reason);
  if (reason) {
    retainClaim(f.tx.idempotencyKey);
    await expect(f.request(creator, '2500', instrument)).resolves.toStrictEqual(result);
    await expect(f.request(creator, '2500', instrument)).resolves.toStrictEqual(result);
    expect(f.provider.authorize).toHaveBeenCalledTimes(1);
    expect(f.provider.capture).toHaveBeenCalledTimes(instrument?.startsWith('fail:') ? 0 : 1);
  }
  expect(f.ledger.enqueue.mock.calls.map(([, event]) => event.eventName)).toEqual(events);
  expect(f.credit).toHaveBeenCalledTimes(reason ? 0 : 1);
  expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(reason ? 2 : 1);
});

it.each([
  {
    label: 'canonicalizes supported refund directives',
    instrument: 'private-marker,lose-refund:,fail-refund:NOT_PERMITTED',
    suffix: '_fail-refund:NOT_PERMITTED,lose-refund:PROVIDER_DECLINED',
    reason: null,
  },
  {
    label: 'declines the entire instrument for an unsupported code',
    instrument: 'fail-refund:NOT_PERMITTED,fail-capture:private-marker',
    suffix: '',
    reason: 'UNSUPPORTED_DIRECTIVE',
  },
])(
  'mock authorization $label without disclosing instrument text',
  async ({ instrument, suffix, reason }) => {
    const f = freshTopUp();
    const result = await f.request(creator, '2500', instrument);
    expect(result).toMatchObject({
      status: reason ? 'FAILED' : 'CAPTURED',
      simulated: true,
      ...(reason ? { failureReason: reason } : {}),
    });
    expect(f.intent.failureReason).toBe(reason);
    if (reason) expect(f.intent.providerReference).toBeNull();
    else expect(f.intent).toMatchObject({ providerReference: `mock_${f.intent.id}${suffix}` });
    expect(f.provider.capture).toHaveBeenCalledTimes(reason ? 0 : 1);
    expect(f.credit).toHaveBeenCalledTimes(reason ? 0 : 1);
    const events = f.ledger.enqueue.mock.calls.map(([, event]) => event);
    expect(inspect([f.intent, events, result], { depth: null })).not.toContain('private-marker');
  },
);

it('keeps the hold when the provider switches money mode during the call', async () => {
  const f = refundRetry('REFUNDED');
  f.provider.refund.mockImplementationOnce(async () => {
    f.provider.simulated = false;
    return { ...operatorAttempt, outcome: 'REFUNDED', simulated: false };
  });
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.intent.failureReason).toBe('REFUND_UNKNOWN');
  expect(f.reconciliation.recordOutcome).not.toHaveBeenCalled();
  expect(f.release).not.toHaveBeenCalled();
  expect(f.ledger.reverse).not.toHaveBeenCalled();
});

function expectSingleFailure(f: ReturnType<typeof retry>, reason: string): void {
  const failures = f.ledger.enqueue.mock.calls.filter(
    ([, event]) => event.eventName === ECONOMIC_EVENTS.PAYMENT_FAILED,
  );
  expect(failures).toHaveLength(1);
  const [tx, event] = failures[0]!;
  expect(tx).toBe(f.tx);
  expect(event).toMatchObject({ aggregateId: f.intent.id, organizationId });
  const payload = paymentFailedPayload.strict().parse(event.payload);
  expect(payload).toEqual({
    paymentIntentId: f.intent.id,
    organizationId,
    amountMinor: '2500',
    currency: 'IRR',
    provider: 'mock',
    simulated: true,
    reason,
    failedAt: expect.any(String),
  });
  expect(f.intent).toMatchObject({
    status: 'FAILED',
    transactionId: null,
    failureReason: 'CAPTURE_NOT_CREDITED',
    failedAt: new Date(payload.failedAt),
  });
  expect(f.provider.capture).toHaveBeenCalledTimes(1);
  expect(f.provider.refund).toHaveBeenCalledTimes(1);
  expect(f.credit).not.toHaveBeenCalled();
  expect(f.ledger.post).not.toHaveBeenCalled();
  expect(f.ledger.reverse).not.toHaveBeenCalled();
}

it('compensates a real mock capture once with the exact uncredited attempt', async () => {
  const f = freshTopUp();
  retainClaim(f.tx.idempotencyKey);
  f.tx.transaction.create.mockRejectedValueOnce(
    RastaError.internal('sample capture write failure'),
  );
  const receipt = await f.request();
  expect(receipt).toMatchObject({
    status: 'FAILED',
    failureReason: 'CAPTURE_NOT_CREDITED',
    balances: null,
  });
  await expect(f.request()).resolves.toEqual(receipt);
  expectSingleFailure(f, 'CAPTURE_COMPENSATED');
  expect(f.provider.refund).toHaveBeenCalledWith(
    expect.objectContaining({
      ...defaultTerms,
      idempotencyKey: key + ':uncredited',
      paymentIntentId: f.intent.id,
    }),
  );
  expect(f.reconciliation.recordOutcome).not.toHaveBeenCalled();
  expect(f.ledger.enqueue.mock.calls.map(([, event]) => event.eventName)).toEqual([
    'PAYMENT_AUTHORIZED',
    'PAYMENT_FAILED',
  ]);
});

it('preserves the specific wallet limit reason after immediate compensation and replay', async () => {
  const f = freshTopUp();
  f.credit.mockRejectedValueOnce(walletBalanceLimit(walletId));
  const receipt = await f.request();
  expect(receipt).toMatchObject({
    status: 'FAILED',
    failureReason: 'WALLET_BALANCE_LIMIT',
    balances: null,
  });
  await expect(f.request()).resolves.toEqual(receipt);
  expect(f.intent.failureReason).toBe('WALLET_BALANCE_LIMIT');
  expect(f.credit).toHaveBeenCalledTimes(1);
  expect(f.provider.refund).toHaveBeenCalledTimes(1);
  expect(f.ledger.enqueue).toHaveBeenCalledTimes(2);
  expect(f.ledger.enqueue).toHaveBeenLastCalledWith(
    f.tx,
    expect.objectContaining({
      eventName: ECONOMIC_EVENTS.PAYMENT_FAILED,
      payload: expect.objectContaining({ reason: 'WALLET_BALANCE_LIMIT' }),
    }),
  );
});

it('keeps the hold unresolved when the restarted mock has no capture evidence', async () => {
  const f = refundRetry('REFUNDED');
  const restarted = new MockPaymentProvider();
  f.provider.refund.mockImplementation((request: RefundRequest) => restarted.refund(request));
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.intent).toMatchObject({ status: 'CAPTURED', failureReason: REFUND_UNKNOWN });
  expectUnresolved(f, 'REFUND');
  expect(f.release).not.toHaveBeenCalled();
});

it('rejects a cached success when the mock actually refused this refund attempt', async () => {
  const f = refundRetry('REFUNDED');
  const mock = new MockPaymentProvider();
  f.provider.refund.mockImplementation(async (request: RefundRequest) => {
    await mock.authorize({ ...request, organizationId, idempotencyKey: key });
    await mock.capture({ ...request, idempotencyKey: key });
    const first = { ...request, idempotencyKey: `${key}:uncredited` };
    const success = await mock.refund(first);
    expect(success.outcome).toBe('REFUNDED');
    await expect(mock.refund(request)).resolves.toMatchObject({
      outcome: 'FAILED',
      failureCode: ALREADY_REFUNDED,
    });
    return success;
  });
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.intent.failureReason).toBe(REFUND_UNKNOWN);
  expectUnresolved(f, 'REFUND');
  expect(f.release).not.toHaveBeenCalled();
});

function refundReply(reply: unknown) {
  const bindReference = topUpReply(reply);
  return async ({
    paymentIntentId,
    idempotencyKey,
    amountMinor,
    currency,
  }: RefundRequest): Promise<unknown> => {
    const bound = await bindReference({ paymentIntentId });
    return bound && typeof bound === 'object'
      ? { paymentIntentId, idempotencyKey, amountMinor, currency, ...bound }
      : bound;
  };
}

function uncreditedCapture(reply: unknown) {
  const f = freshTopUp();
  f.tx.transaction.create.mockRejectedValueOnce(
    RastaError.internal('sample capture write failure'),
  );
  f.provider.refund.mockImplementation(refundReply(reply));
  return f;
}

function expectUnresolved(
  f: Pick<ReturnType<typeof retry>, 'intent' | 'reconciliation' | 'tx' | 'provider' | 'ledger'>,
  kind: 'REFUND' | 'UNCREDITED_REFUND',
  instrument?: string,
): void {
  expect(f.reconciliation.recordOutcome).not.toHaveBeenCalled();
  expect(f.reconciliation.close).not.toHaveBeenCalled();
  expect(f.reconciliation.open).toHaveBeenLastCalledWith(expect.anything(), {
    organizationId,
    paymentIntentId: f.intent.id,
    kind,
    outcome: 'PROVIDER_OUTCOME_UNKNOWN',
    due: 'GRACE',
  });
  expect(f.provider.refund).toHaveBeenCalledTimes(1);
  expect(f.provider.refund).toHaveBeenCalledWith(
    expect.objectContaining({
      paymentIntentId: f.intent.id,
      idempotencyKey: key + (kind === 'REFUND' ? ':refund' : ':uncredited'),
      providerReference: mockAuthorizationTerms(f.intent.id, instrument).providerReference,
    }),
  );
  expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
  expect(f.ledger.reverse).not.toHaveBeenCalled();
}

describe.each([
  ...(['REFUNDED', 'FAILED'] as const).flatMap((outcome) => [
    {
      label: 'missing amount for ' + outcome,
      reply: { ...simulated, outcome, amountMinor: undefined },
    },
    {
      label: 'missing currency for ' + outcome,
      reply: { ...simulated, outcome, currency: undefined },
    },
    { label: 'crossed amount for ' + outcome, reply: { ...simulated, outcome, amountMinor: 100n } },
    { label: 'crossed currency for ' + outcome, reply: { ...simulated, outcome, currency: 'USD' } },
    {
      label: 'crossed attempt key for ' + outcome,
      reply: { ...simulated, outcome, idempotencyKey: 'other-attempt' },
    },
    {
      label: 'crossed intent for ' + outcome,
      reply: { ...simulated, outcome, paymentIntentId: 'other-intent' },
    },
    {
      label: 'missing attempt key for ' + outcome,
      reply: { ...simulated, outcome, idempotencyKey: undefined },
    },
    {
      label: 'missing intent for ' + outcome,
      reply: { ...simulated, outcome, paymentIntentId: undefined },
    },
  ]),
  { label: 'unknown outcome', reply: { ...simulated, outcome: 'UNKNOWN' } },
  { label: 'missing outcome', reply: simulated },
  { label: 'missing reply', reply: undefined },
  { label: 'null reply', reply: null },
  { label: 'missing simulation flag', reply: { outcome: 'FAILED', providerReference: 'sample' } },
  {
    label: 'string simulation flag',
    reply: { ...simulated, outcome: 'FAILED', simulated: 'true' },
  },
  { label: 'nonsimulated success', reply: { ...simulated, outcome: 'REFUNDED', simulated: false } },
  { label: 'nonsimulated decline', reply: { ...simulated, outcome: 'FAILED', simulated: false } },
  { label: 'missing reference', reply: { simulated: true, outcome: 'REFUNDED' } },
  { label: 'blank reference', reply: { ...simulated, outcome: 'FAILED', providerReference: ' ' } },
  {
    label: 'crossed success',
    reply: { ...simulated, outcome: 'REFUNDED', providerReference: 'other-payment' },
  },
  {
    label: 'crossed decline',
    reply: { ...simulated, outcome: 'FAILED', providerReference: 'other-payment' },
  },
  { label: 'malformed failure code', reply: { ...simulated, outcome: 'FAILED', failureCode: [] } },
  ...['PROVIDER_UNAVAILABLE', 'ISSUER_TIMEOUT', 'private text', 1].map((failureCode) => ({
    label: 'uncertain or invalid decline ' + failureCode,
    reply: { ...simulated, outcome: 'FAILED', failureCode },
  })),
  {
    label: 'unexpected authority',
    reply: { ...simulated, outcome: 'FAILED', authoritative: false },
  },
  {
    label: 'already refunded under another key',
    reply: { ...simulated, outcome: 'FAILED', failureCode: ALREADY_REFUNDED },
  },
  {
    label: 'contradictory success',
    reply: { ...simulated, outcome: 'REFUNDED', failureCode: 'NOT_PERMITTED' },
  },
  {
    label: 'unrecognized decline',
    reply: { ...simulated, outcome: 'FAILED', failureCode: 'REFUND_PENDING' },
  },
])('invalid refund reply: $label', ({ reply }) => {
  it('preserves the operator hold through a same-key retry', async () => {
    const f = refundRetry('REFUNDED');
    const record = jest.spyOn(f.payments, 'recordRefund');
    f.provider.refund.mockImplementation(refundReply(reply));
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.keys.deleteMany).toHaveBeenCalledTimes(1);
    f.keys.create.mockResolvedValueOnce(undefined); // Reclaim the failed request.
    await expect(f.request()).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
    expect(f.intent).toMatchObject({ status: 'CAPTURED', failureReason: REFUND_UNKNOWN });
    expectUnresolved(f, 'REFUND');
    expect(f.place).toHaveBeenCalledTimes(1);
    expect(f.release).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(f.tx.paymentRefundDecline.createMany).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organizationId,
        eventName: 'PAYMENT_REFUND_UNRECONCILED',
        payload: expect.objectContaining({ reason: 'PROVIDER_OUTCOME_UNKNOWN' }),
      }),
    );
  });

  it('blocks a same-key credit after an unanswered compensation', async () => {
    const f = uncreditedCapture(reply);
    await expect(f.request()).rejects.toMatchObject(unresolvedTopUp);
    await expect(f.request()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.intent).toMatchObject({
      status: 'AUTHORIZED',
      failureReason: CAPTURED_REFUND_UNKNOWN,
    });
    expectUnresolved(f, 'UNCREDITED_REFUND');
    expect(f.provider.authorize).toHaveBeenCalledTimes(1);
    expect(f.provider.capture).toHaveBeenCalledTimes(1);
    expect(f.tx.transaction.create).toHaveBeenCalledTimes(1);
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organizationId,
        eventName: 'PAYMENT_CAPTURE_UNRECONCILED',
        payload: expect.objectContaining({ providerRefund: 'UNKNOWN' }),
      }),
    );
  });
});

it('refuses a full wallet before authorization without marking it unresolved', async () => {
  const f = freshTopUp();
  f.wallet.ledgerBalanceMinor = MAX_AMOUNT_MINOR;
  await expect(f.request()).rejects.toMatchObject({
    code: 'BUSINESS_RULE_VIOLATION',
    internalContext: { reason: 'WALLET_BALANCE_LIMIT' },
    message: walletBalanceLimit(walletId).message,
  });
  expect(f.provider.authorize).not.toHaveBeenCalled();
  expect(f.tx.paymentIntent.create).not.toHaveBeenCalled();
});

it('does not compensate or repeat a capture when commit evidence is unreadable', async () => {
  const f = freshTopUp();
  f.credit.mockRejectedValueOnce(walletBalanceLimit(walletId));
  f.tx.transaction.findFirst.mockRejectedValueOnce(new Error('private read failure'));
  await expect(f.request()).rejects.toMatchObject(unresolvedTopUp);
  await expect(f.request()).rejects.toMatchObject(unresolvedTopUp);
  expect(f.provider.refund).not.toHaveBeenCalled();
  expect(f.provider.authorize).toHaveBeenCalledTimes(1);
  expect(f.provider.capture).toHaveBeenCalledTimes(1);
  expect(f.credit).toHaveBeenCalledTimes(1);
  expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
});

it('keeps a balance race unresolved when the refund times out, even on retry', async () => {
  const f = freshTopUp();
  f.credit.mockRejectedValueOnce(walletBalanceLimit(walletId));
  f.provider.refund.mockRejectedValueOnce(new Error('private provider response'));
  for (const attempt of [1, 2]) {
    await expect(f.request()).rejects.toMatchObject({
      ...unresolvedTopUp,
      message:
        'The top-up outcome is unresolved. Retry only with the same idempotency key and request.',
    });
    expect(f.tx.idempotencyKey.create).toHaveBeenCalledTimes(attempt);
  }
  expectUnresolved(f, 'UNCREDITED_REFUND');
  expect(f.intent).toMatchObject({ failureReason: CAPTURED_REFUND_UNKNOWN, transactionId: null });
  expect(f.provider.authorize).toHaveBeenCalledTimes(1);
  expect(f.provider.capture).toHaveBeenCalledTimes(1);
  expect(f.credit).toHaveBeenCalledTimes(1);
});

it('keeps a balance race unresolved until a declined refund permits one successful credit', async () => {
  const f = freshTopUp();
  f.credit
    .mockRejectedValueOnce(walletBalanceLimit(walletId))
    .mockRejectedValueOnce(walletBalanceLimit(walletId));
  f.provider.refund.mockImplementation(
    refundReply({ ...simulated, outcome: 'FAILED', failureCode: 'NOT_PERMITTED' }),
  );
  await expect(f.request()).rejects.toMatchObject(unresolvedTopUp);
  await expect(f.request()).rejects.toMatchObject(unresolvedTopUp);
  expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
  expect(f.reconciliation.recordOutcome).toHaveBeenCalledWith(
    f.tx,
    expect.objectContaining({
      organizationId,
      paymentIntentId: f.intent.id,
      kind: 'UNCREDITED_REFUND',
      attemptKey: key + ':uncredited',
      outcome: 'DECLINED',
      providerReference: `mock_${f.intent.id}`,
    }),
  );
  expect(f.intent.failureReason).toBe(CAPTURED_NOT_CREDITED);
  const receipt = await f.request();
  expect(receipt).toMatchObject({ status: 'CAPTURED' });
  await expect(f.request()).resolves.toEqual(receipt);
  expect(f.credit).toHaveBeenCalledTimes(3);
  expect(f.provider.authorize).toHaveBeenCalledTimes(1);
  expect(f.provider.capture).toHaveBeenCalledTimes(1);
  expect(f.provider.refund).toHaveBeenCalledTimes(1);
});

it('rechecks the original terms after compensation and never repeats the refund', async () => {
  const f = uncreditedCapture({ ...simulated, outcome: 'REFUNDED' });
  const refund = f.provider.refund.getMockImplementation()!;
  f.provider.refund.mockImplementationOnce(async (request: RefundRequest) => {
    const reply = await refund(request);
    f.intent.amountMinor = 500n;
    return reply;
  });
  const request = () => f.request(creator, '50');
  await expect(request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  f.intent.amountMinor = 50n;
  await expect(request()).rejects.toMatchObject(unresolvedTopUp);
  expect(f.intent.status).toBe('AUTHORIZED');
  expect(f.provider.refund).toHaveBeenCalledTimes(1);
  expect(f.provider.capture).toHaveBeenCalledTimes(1);
  expect(f.credit).not.toHaveBeenCalled();
  expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
  expect(f.ledger.enqueue.mock.calls.map(([, event]) => event.eventName)).toEqual([
    'PAYMENT_AUTHORIZED',
  ]);
});

it('records a confirmed return if the wallet freezes during compensation', async () => {
  const f = uncreditedCapture({ ...simulated, outcome: 'REFUNDED' });
  const refund = f.provider.refund.getMockImplementation()!;
  f.provider.refund.mockImplementationOnce(async (request: RefundRequest) => {
    f.wallet.status = 'FROZEN';
    return refund(request);
  });
  await expect(f.request()).resolves.toMatchObject({
    status: 'FAILED',
    failureReason: 'CAPTURE_NOT_CREDITED',
    balances: null,
  });
  expect(f.credit).not.toHaveBeenCalled();
  expect(f.intent.status).toBe('FAILED');
});

it('closes a returned capture without credit on explicit simulated success', async () => {
  const f = uncreditedCapture({ ...simulated, outcome: 'REFUNDED' });
  const receipt = await f.request();
  expect(receipt).toMatchObject({
    status: 'FAILED',
    failureReason: 'CAPTURE_NOT_CREDITED',
    balances: null,
  });
  retainClaim(f.tx.idempotencyKey);
  await expect(f.request()).resolves.toEqual(receipt);
  await expect(f.request()).resolves.toEqual(receipt);
  expect(f.provider.refund).toHaveBeenCalledTimes(1);
  expect(f.intent.status).toBe('FAILED');
  expect(f.ledger.enqueue.mock.calls.map(([, event]) => event.eventName)).toEqual([
    'PAYMENT_AUTHORIZED',
    'PAYMENT_FAILED',
  ]);
  expect(f.reconciliation.recordOutcome).not.toHaveBeenCalled();
  expect(f.credit).not.toHaveBeenCalled();
});

function recovery(kind: ClaimedTask['kind'] = 'REFUND', terms = defaultTerms) {
  const f = refundRetry('REFUNDED', terms);
  f.intent.failureReason = REFUND_UNKNOWN;
  if (kind === 'UNCREDITED_REFUND') {
    f.intent.status = 'AUTHORIZED';
    f.intent.transactionId = null;
    f.intent.failureReason = CAPTURED_REFUND_UNKNOWN;
    f.tx.walletHold.findFirst.mockResolvedValue(null);
    f.tx.walletHold.findUnique.mockResolvedValue(null);
  }
  const worker = recoveryWorker(f, kind);
  const { run, ownership, tasks } = worker;
  const escalated = async (outcome: string): Promise<void> => {
    await expect(run()).resolves.toBe('escalated');
    expect(ownership.escalate).toHaveBeenCalledWith(f.tx, outcome, false);
    expect(ownership.finish).not.toHaveBeenCalled();
    expect(tasks.recordOutcome).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
    expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
  };
  return { ...f, ...worker, escalated };
}

function recoveryWorker(
  f: Omit<ReturnType<typeof retry>, 'request'>,
  kind: ClaimedTask['kind'],
  fixture?: MockPaymentProvider,
) {
  const task: ClaimedTask = {
    id: 'sample-task',
    organizationId,
    paymentIntentId: f.intent.id,
    kind,
    attempts: 0,
    createdAt: new Date(),
    correlationId: 'sample-recovery',
    leaseToken: 'sample-lease',
  };
  const ownership = {
    verify: jest.fn().mockResolvedValue(true),
    finish: jest.fn().mockResolvedValue(1),
    escalate: jest.fn().mockResolvedValue(1),
  };
  const tasks = {
    ownershipOf: () => ownership,
    recordOutcome: jest.fn(),
    retryLater: jest.fn().mockResolvedValue(1),
  };
  const attempt = {
    paymentIntentId: f.intent.id,
    providerReference: simulated.providerReference,
    idempotencyKey: kind === 'REFUND' ? `${key}:refund` : `${key}:uncredited`,
  };
  const query = { ...attempt, amountMinor: f.intent.amountMinor, currency: f.intent.currency };
  const confirmed = { ...query, refund: 'REFUNDED', authoritative: true, simulated: true };
  const getRefundStatus = jest.fn().mockResolvedValue(confirmed);
  const reconciler = new PaymentReconciler(
    f.prisma,
    f.payments,
    tasks as unknown as PaymentReconciliationRepository,
    fixture ??
      (Object.assign(f.provider, {
        getRefundStatus,
        authoritativeAbsence: true,
      }) as unknown as PaymentProvider),
    f.ledger as unknown as LedgerService,
    f.repository,
    f.env,
  );
  const run = () => runWithContext(creator, () => reconciler.reconcile(task));
  return { reconciler, run, getRefundStatus, query, confirmed, task, ownership, tasks };
}

it('keeps reconciliation pending when a credit contradicts a confirmed return', async () => {
  const f = recovery('UNCREDITED_REFUND');
  f.tx.transaction.findFirst.mockResolvedValue({ id: 'existing-credit' });
  await expect(f.run()).resolves.toBe('retried');
  expect(f.intent).toMatchObject({
    status: 'AUTHORIZED',
    failureReason: CAPTURED_REFUND_UNKNOWN,
    failedAt: null,
  });
  expect(f.ownership.finish).not.toHaveBeenCalled();
  expect(f.tasks.recordOutcome).not.toHaveBeenCalled();
  expect(f.ledger.enqueue).not.toHaveBeenCalled();
});

const insufficientFunds = 'fail-refund:INSUFFICIENT_FUNDS';
const hangingRefund = 'hang-refund:';
const lostRefund = 'lose-refund:';

it('recovers a lost compensation reply once across duplicate task and top-up delivery', async () => {
  const mock = new MockPaymentProvider();
  const f = freshTopUp(mock);
  f.tx.transaction.create.mockRejectedValueOnce(
    RastaError.internal('sample capture write failure'),
  );
  const request = () => f.request(creator, '2500', lostRefund);
  await expect(request()).rejects.toMatchObject(unresolvedTopUp);
  expect(f.intent.failureReason).toBe(CAPTURED_REFUND_UNKNOWN);

  const worker = recoveryWorker(f, 'UNCREDITED_REFUND');
  worker.getRefundStatus.mockImplementation(mock.getRefundStatus.bind(mock));
  await expect(worker.run()).resolves.toBe('resolved_uncredited');
  worker.ownership.verify.mockResolvedValue(false);
  await expect(worker.run()).resolves.toBe('lost_lease');
  await expect(request()).resolves.toMatchObject({
    status: 'FAILED',
    failureReason: 'CAPTURE_NOT_CREDITED',
    balances: null,
  });
  expectSingleFailure(f, 'CAPTURE_NOT_CREDITED');
  expect(worker.getRefundStatus).toHaveBeenCalledTimes(1);
  expect(worker.ownership.finish).toHaveBeenCalledTimes(1);
  expect(worker.tasks.recordOutcome).toHaveBeenCalledTimes(1);
  expect(f.ledger.enqueue).toHaveBeenLastCalledWith(
    f.tx,
    expect.objectContaining({
      eventName: ECONOMIC_EVENTS.PAYMENT_RECONCILIATION_RESOLVED,
      payload: expect.objectContaining({
        paymentIntentId: f.intent.id,
        organizationId,
        resolution: 'UNCREDITED_REFUNDED',
      }),
    }),
  );
  expect(f.ledger.enqueue.mock.calls.map(([, event]) => event.eventName)).toEqual([
    'PAYMENT_AUTHORIZED',
    'PAYMENT_CAPTURE_UNRECONCILED',
    'PAYMENT_FAILED',
    'PAYMENT_RECONCILIATION_RESOLVED',
  ]);
});

it('releases the hold once for an exact mock decline and its same-key retry', async () => {
  const f = refundRetry('FAILED');
  const mock = new MockPaymentProvider();
  const { providerReference } = mockAuthorizationTerms(f.intent.id, insufficientFunds);
  f.intent.providerReference = providerReference;
  await mock.authorize({
    ...defaultTerms,
    organizationId,
    paymentIntentId: f.intent.id,
    idempotencyKey: key,
    instrument: insufficientFunds,
  });
  await mock.capture({
    ...defaultTerms,
    paymentIntentId: f.intent.id,
    providerReference,
    idempotencyKey: key,
  });
  f.provider.refund.mockImplementation(mock.refund.bind(mock));
  const decline = { code: 'BUSINESS_RULE_VIOLATION', refusal: 'REFUND_DECLINED' };
  await expect(f.request()).rejects.toMatchObject(decline);
  await expect(f.request()).rejects.toMatchObject(decline);
  f.once();
});

it.each(['REFUND', 'UNCREDITED_REFUND'] as const)(
  'rejects a claim of authoritative absence for hanging %s',
  async (kind) => {
    const f = recovery(kind);
    const { providerReference } = mockAuthorizationTerms(f.intent.id, hangingRefund);
    f.intent.providerReference = providerReference;
    f.getRefundStatus.mockResolvedValue({ ...f.confirmed, providerReference, refund: 'NOT_FOUND' });
    await f.escalated('PROVIDER_MISMATCH');
    expect(f.credit).not.toHaveBeenCalled();
  },
);

it.each([
  [lostRefund, 'resolved_refunded'],
  [lostRefund + ',' + insufficientFunds, 'resolved_declined'],
  [hangingRefund, 'retried'],
] as const)('recovers only recorded mock evidence for %s', async (instrument, resolution) => {
  const f = recovery();
  const { providerReference } = mockAuthorizationTerms(f.intent.id, instrument);
  f.intent.providerReference = providerReference;
  f.intent.failureReason = null;
  const timed = new TimedPaymentProvider(new MockPaymentProvider(), 20);
  await timed.authorize({ ...f.query, organizationId, idempotencyKey: key, instrument });
  await timed.capture({ ...f.query, providerReference, idempotencyKey: key });
  f.provider.refund.mockImplementation(timed.refund.bind(timed));
  f.getRefundStatus.mockImplementation(timed.getRefundStatus.bind(timed));

  const error =
    instrument === hangingRefund
      ? { code: PROVIDER_TIMEOUT }
      : { message: 'simulated lost provider response' };
  await expect(f.request()).rejects.toMatchObject(error);
  expectUnresolved(f, 'REFUND', instrument);
  expect(f.release).not.toHaveBeenCalled();
  await expect(f.run()).resolves.toBe(resolution);
  expect(f.provider.refund).toHaveBeenCalledTimes(1);
  expect(f.getRefundStatus).toHaveBeenCalledWith({ ...f.query, providerReference });
  expect(f.release).toHaveBeenCalledTimes(resolution === 'retried' ? 0 : 1);
  expect(f.ledger.reverse).toHaveBeenCalledTimes(resolution === 'resolved_refunded' ? 1 : 0);
  expect(f.tasks.recordOutcome).toHaveBeenCalledTimes(resolution === 'retried' ? 0 : 1);
});

describe.each([
  { instrument: insufficientFunds, outcome: 'REFUNDED' },
  { instrument: insufficientFunds, outcome: 'FAILED', failureCode: 'NOT_PERMITTED' },
  { instrument: insufficientFunds, outcome: 'FAILED', failureCode: 'REFUND_DECLINED' },
  { instrument: insufficientFunds, outcome: 'FAILED' },
  { instrument: hangingRefund, outcome: 'REFUNDED' },
  {
    instrument: hangingRefund + ',' + insufficientFunds,
    outcome: 'FAILED',
    failureCode: 'INSUFFICIENT_FUNDS',
  },
  { instrument: lostRefund, outcome: 'FAILED', failureCode: 'NOT_PERMITTED' },
])('contradictory mock refund %#', ({ instrument, outcome, ...code }) => {
  const reply = { simulated: true, outcome, ...code };

  it('retains the operator hold across a retry', async () => {
    const f = refundRetry('REFUNDED');
    const { providerReference } = mockAuthorizationTerms(f.intent.id, instrument);
    f.intent.providerReference = providerReference;
    f.provider.refund.mockResolvedValue({ ...operatorAttempt, providerReference, ...reply });
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    f.keys.create.mockResolvedValueOnce(undefined);
    await expect(f.request()).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
    expect(f.intent).toMatchObject({ status: 'CAPTURED', failureReason: REFUND_UNKNOWN });
    expectUnresolved(f, 'REFUND', instrument);
    expect(f.place).toHaveBeenCalledTimes(1);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.tx.paymentRefundDecline.createMany).not.toHaveBeenCalled();
  });

  it('keeps an uncredited capture unresolved across a retry', async () => {
    const f = uncreditedCapture(reply);
    f.provider.refund.mockImplementation(
      async ({ reason: _reason, ...attempt }: RefundRequest) => ({
        ...attempt,
        ...reply,
      }),
    );
    const request = () => f.request(creator, '2500', instrument);
    await expect(request()).rejects.toMatchObject(unresolvedTopUp);
    await expect(request()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.intent).toMatchObject({
      status: 'AUTHORIZED',
      failureReason: CAPTURED_REFUND_UNKNOWN,
    });
    expectUnresolved(f, 'UNCREDITED_REFUND', instrument);
    expect(f.credit).not.toHaveBeenCalled();
  });

  it.each(['REFUND', 'UNCREDITED_REFUND'] as const)('escalates %s status', async (kind) => {
    const f = recovery(kind);
    const { providerReference } = mockAuthorizationTerms(f.intent.id, instrument);
    f.intent.providerReference = providerReference;
    f.getRefundStatus.mockResolvedValue({
      ...f.confirmed,
      providerReference,
      refund: outcome === 'FAILED' ? 'DECLINED' : outcome,
      ...code,
    });
    await f.escalated('PROVIDER_MISMATCH');
    expect(f.credit).not.toHaveBeenCalled();
  });
});

const originalTerms = { amountMinor: 100n, currency: 'IRR' };

async function recordedRefund(mock = new MockPaymentProvider(), tenant = organizationId) {
  const original = {
    paymentIntentId: operatorAttempt.paymentIntentId,
    providerReference: operatorAttempt.providerReference,
    idempotencyKey: operatorAttempt.idempotencyKey,
    ...originalTerms,
    reason: 'sample refund',
  };
  await mock.authorize({ ...original, organizationId: tenant, idempotencyKey: key });
  await mock.capture({ ...original, idempotencyKey: key });
  const reply = await mock.refund(original);
  const status = await mock.getRefundStatus(original);
  expect(reply.outcome).toBe('REFUNDED');
  expect(status).toMatchObject({ refund: 'REFUNDED', authoritative: true });
  return { mock, original, reply, status };
}

it('accepts a genuine retry for the same terms with one hold release and reversal', async () => {
  const { mock } = await recordedRefund();
  const f = refundRetry('REFUNDED', originalTerms);
  f.provider.refund.mockImplementation(mock.refund.bind(mock));
  const result = await f.request();
  expect(result).toMatchObject({ amountMinor: '100', simulated: true });
  await expect(f.request()).resolves.toStrictEqual(result);
  f.once();
});

it('reconciles an exact retry from the original mock record', async () => {
  const { mock } = await recordedRefund();
  const f = recovery('REFUND', originalTerms);
  f.getRefundStatus.mockImplementation(mock.getRefundStatus.bind(mock));
  await expect(f.run()).resolves.toBe('resolved_refunded');
  expect(f.release).toHaveBeenCalledTimes(1);
  expect(f.ledger.reverse).toHaveBeenCalledTimes(1);
});

it('keeps the hold if the adapter rewrites the requested amount before replying', async () => {
  const { reply } = await recordedRefund();
  const f = refundRetry('REFUNDED');
  f.provider.refund.mockImplementation(async (request: RefundRequest) => {
    request.amountMinor = reply.amountMinor;
    return reply;
  });
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expectUnresolved(f, 'REFUND');
  expect(f.release).not.toHaveBeenCalled();
});

describe.each([100n, 200n])(
  'unsupported refund currency against a 100 IRR refund %#',
  (amountMinor) => {
    const terms = { amountMinor, currency: 'USD' };

    it('refuses the intent before placing a hold or asking for a refund', async () => {
      const { reply } = await recordedRefund();
      const f = refundRetry('REFUNDED', terms);
      f.provider.refund.mockResolvedValue(reply);
      await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(f.place).not.toHaveBeenCalled();
      expect(f.provider.refund).not.toHaveBeenCalled();
      expect(f.release).not.toHaveBeenCalled();
      expect(f.ledger.reverse).not.toHaveBeenCalled();
      expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
    });

    it('escalates before lookup and preserves the original refund', async () => {
      const { mock, original, reply, status } = await recordedRefund();
      const f = recovery('REFUND', terms);
      await expect(mock.getRefundStatus(f.query)).resolves.toMatchObject({
        refund: 'UNKNOWN',
        authoritative: false,
      });
      await f.escalated('INTENT_MISMATCH');
      expect(f.getRefundStatus).not.toHaveBeenCalled();
      await expect(mock.refund(original)).resolves.toEqual(reply);
      await expect(mock.getRefundStatus(original)).resolves.toEqual(status);
    });
  },
);

describe('replayed 100 IRR refund against a different amount', () => {
  const terms = { amountMinor: 200n, currency: 'IRR' };
  it('keeps the operator hold on a genuine reply for different terms', async () => {
    const { reply } = await recordedRefund();
    const f = refundRetry('REFUNDED', terms);
    f.provider.refund.mockResolvedValue(reply);
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.provider.refund).toHaveBeenCalledWith(expect.objectContaining(terms));
    expect(f.intent.failureReason).toBe(REFUND_UNKNOWN);
    expectUnresolved(f, 'REFUND');
    expect(f.release).not.toHaveBeenCalled();
  });

  it('escalates a genuine status for different terms and preserves genuine retries', async () => {
    const { mock, original, reply, status } = await recordedRefund();
    const f = recovery('REFUND', terms);
    await expect(mock.getRefundStatus(f.query)).resolves.toMatchObject({
      refund: 'UNKNOWN',
      authoritative: false,
    });
    f.getRefundStatus.mockResolvedValue(status);
    await f.escalated('PROVIDER_MISMATCH');
    expect(f.getRefundStatus).toHaveBeenCalledWith(f.query);
    await expect(mock.refund(original)).resolves.toEqual(reply);
    await expect(mock.getRefundStatus(original)).resolves.toEqual(status);
  });
});

describe.each(['REFUND', 'UNCREDITED_REFUND'] as const)('%s status binding', (kind) => {
  it.each([null, 'mock_other'])(
    'escalates an invalid reference before lookup %#',
    async (providerReference) => {
      const f = recovery(kind);
      Object.assign(f.intent, { providerReference });
      await f.escalated('INTENT_MISMATCH');
      expect(f.getRefundStatus).not.toHaveBeenCalled();
    },
  );

  const otherKey = kind === 'REFUND' ? `${key}:uncredited` : `${key}:refund`;
  it.each([{ amountMinor: 1n }, { currency: 'USD' }])(
    'cannot settle a refund with different capture terms %#',
    async (change) => {
      const f = recovery(kind);
      const mock = new MockPaymentProvider();
      const request = { ...f.query, ...change, reason: 'sample refund' };
      const authorization = mock.authorize({ ...request, organizationId, idempotencyKey: key });
      if ('currency' in change) {
        // An unsupported currency cannot enter the provider's capture cache.
        await expect(authorization).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      } else {
        await authorization;
        await mock.capture({ ...request, idempotencyKey: key });
        await expect(mock.refund(request)).resolves.toMatchObject({ outcome: 'REFUNDED' });
      }
      f.getRefundStatus.mockImplementation(mock.getRefundStatus.bind(mock));
      await expect(f.run()).resolves.toBe('retried');
      expect(f.tasks.retryLater).toHaveBeenCalledWith(
        f.task,
        'PROVIDER_OUTCOME_UNKNOWN',
        expect.any(Number),
        true,
      );
      expect(f.tasks.recordOutcome).not.toHaveBeenCalled();
      expect(f.ownership.finish).not.toHaveBeenCalled();
      expect(f.release).not.toHaveBeenCalled();
      expect(f.ledger.reverse).not.toHaveBeenCalled();
      expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
    },
  );

  it('keeps a second attempt on an already refunded reference unresolved', async () => {
    const f = recovery(kind);
    const mock = new MockPaymentProvider();
    const request = { ...f.query, reason: 'sample refund' };
    await mock.authorize({ ...request, organizationId, idempotencyKey: key });
    await mock.capture({ ...request, idempotencyKey: key });
    const first = { ...request, idempotencyKey: otherKey };
    await expect(mock.refund(first)).resolves.toMatchObject({ outcome: 'REFUNDED' });
    const second = await mock.refund(request);
    expect(second).toMatchObject({
      outcome: 'FAILED',
      providerReference: request.providerReference,
      failureCode: ALREADY_REFUNDED,
    });
    await expect(mock.refund(request)).resolves.toEqual(second);
    f.getRefundStatus.mockImplementation(mock.getRefundStatus.bind(mock));
    await f.escalated('PROVIDER_MISMATCH');
    expect(f.getRefundStatus).toHaveBeenCalledWith(f.query);
    await expect(mock.refund(first)).resolves.toMatchObject({ outcome: 'REFUNDED' });
  });

  it.each([
    { refund: 'REFUNDED', failureCode: 'NOT_PERMITTED' },
    { refund: 'NOT_FOUND', failureCode: ALREADY_REFUNDED },
    { refund: 'DECLINED', failureCode: 'REFUND_PENDING' },
    { refund: 'DECLINED', failureCode: 'PROVIDER_UNAVAILABLE' },
    { refund: 'DECLINED', failureCode: 'ISSUER_TIMEOUT' },
    { refund: 'DECLINED', failureCode: [] },
  ])('rejects conflicting status evidence (%j)', async (change) => {
    const f = recovery(kind);
    f.getRefundStatus.mockResolvedValue({ ...f.confirmed, ...change });
    await f.escalated('PROVIDER_MISMATCH');
  });

  it.each([
    { refund: 'REFUNDED', amountMinor: undefined },
    { refund: 'DECLINED', currency: undefined },
    { refund: 'DECLINED', amountMinor: 100n },
    { refund: 'NOT_FOUND', currency: 'USD' },
    { refund: 'NOT_FOUND', amountMinor: 100n },
    { refund: 'REFUNDED', idempotencyKey: otherKey },
    { refund: 'DECLINED', idempotencyKey: otherKey },
    { refund: 'NOT_FOUND', idempotencyKey: otherKey },
    { refund: 'REFUNDED', idempotencyKey: undefined },
    { refund: 'DECLINED', paymentIntentId: undefined },
    { refund: 'NOT_FOUND', providerReference: undefined },
    { refund: 'REFUNDED', paymentIntentId: 'other-intent' },
    { refund: 'DECLINED', providerReference: 'other-reference' },
  ])('leaves an unbound reply unresolved %#', async (change) => {
    const f = recovery(kind);
    f.getRefundStatus.mockResolvedValue({ ...f.confirmed, ...change });
    await f.escalated('PROVIDER_MISMATCH');
    expect(f.getRefundStatus).toHaveBeenCalledWith(f.query);
    expect(f.lockIntent).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).toHaveBeenCalledTimes(1);
    const payload = f.ledger.enqueue.mock.calls[0]?.[1].payload;
    expect(paymentReconciliationEscalatedPayload.parse(payload)).toMatchObject({
      organizationId,
      paymentIntentId: f.intent.id,
      kind,
      lastOutcome: 'PROVIDER_MISMATCH',
    });
    expect(JSON.stringify(payload)).not.toContain(otherKey);
    expect(JSON.stringify(payload)).not.toContain('other-reference');
  });

  it('rejects a missing reply', async () => {
    const f = recovery(kind);
    f.getRefundStatus.mockResolvedValue(undefined);
    await f.escalated('PROVIDER_MISMATCH');
  });

  it.each([{ idempotencyKey: otherKey }, { amountMinor: 100n }])(
    'keeps the original attempt even if the provider rewrites its query %#',
    async (change) => {
      const f = recovery(kind);
      f.getRefundStatus.mockImplementation(async (query: typeof f.query) => {
        Object.assign(query, change);
        return { ...f.confirmed, ...query };
      });
      await f.escalated('PROVIDER_MISMATCH');
    },
  );

  it.each([
    [{ refund: 'REFUNDED' }, 'REFUNDED', 'resolved_refunded'],
    [{ refund: 'DECLINED' }, 'DECLINED', 'resolved_declined'],
    [{ refund: 'DECLINED', failureCode: 'NOT_PERMITTED' }, 'DECLINED', 'resolved_declined'],
    [{ refund: 'NOT_FOUND' }, 'NOT_REACHED', 'resolved_not_reached'],
  ] as const)(
    'records a matching %j under the exact attempt',
    async (status, outcome, resolution) => {
      const { refund } = status;
      const f = recovery(kind);
      f.getRefundStatus.mockResolvedValue({ ...f.confirmed, ...status });
      await expect(f.run()).resolves.toBe(kind === 'REFUND' ? resolution : 'resolved_uncredited');
      expect(f.getRefundStatus).toHaveBeenCalledWith(f.query);
      expect(f.tasks.recordOutcome).toHaveBeenCalledTimes(1);
      expect(f.tasks.recordOutcome).toHaveBeenCalledWith(f.tx, {
        organizationId,
        paymentIntentId: f.intent.id,
        kind,
        attemptKey: f.query.idempotencyKey,
        outcome,
        providerReference: null,
      });
      expect(f.ownership.finish).toHaveBeenCalledTimes(1);
      expect(f.release).toHaveBeenCalledTimes(kind === 'REFUND' ? 1 : 0);
      expect(f.ledger.reverse).toHaveBeenCalledTimes(
        kind === 'REFUND' && refund === 'REFUNDED' ? 1 : 0,
      );
      if (kind === 'UNCREDITED_REFUND') {
        if (refund !== 'REFUNDED') {
          expect(f.tx.paymentIntent.update).toHaveBeenCalledWith({
            where: { id: f.intent.id, organizationId },
            data: { failureReason: CAPTURED_NOT_CREDITED },
          });
        }
        expect(f.intent).toMatchObject(
          refund === 'REFUNDED'
            ? { status: 'FAILED', failureReason: 'CAPTURE_NOT_CREDITED' }
            : { status: 'AUTHORIZED', failureReason: CAPTURED_NOT_CREDITED },
        );
      }
    },
  );
});

describe('refund journal evidence', () => {
  it('only reverses the tenant top-up even when a foreign journal shares the reference', async () => {
    const f = refundRetry('REFUNDED');
    const foreign = { ...f.journal, id: 'foreign-journal', organizationId: 'foreign' };
    f.tx.journal.findMany.mockImplementation(({ where }: { where: { organizationId: string } }) => {
      const local = f.ledger.reverse.mock.calls.length
        ? [{ ...f.journal, reversedBy: { id: f.reversal.id } }, f.reversal]
        : [f.journal];
      return [foreign, ...local].filter((j) => j.organizationId === where.organizationId);
    });
    await expect(f.request()).resolves.toMatchObject({
      reversalJournalId: 'sample-reversal',
      amountMinor: '2500',
      simulated: true,
    });
    expect(f.intent.status).toBe('REFUNDED');
    f.once();
    expect(f.tx.journal.findMany).toHaveBeenCalledTimes(3);
    expect(f.tx.journal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId,
          transactionId: f.intent.transactionId,
          journalType: { in: ['WALLET_TOP_UP', 'REVERSAL'] },
        },
        take: 3,
      }),
    );
    expect(f.ledger.ownerOf).toHaveBeenCalledWith('PAYMENT_CLEARING', organizationId);
    expect(f.ledger.reverse).toHaveBeenCalledWith(
      f.tx,
      f.journal.id,
      expect.any(String),
      creator.userId,
    );
  });

  it.each<[string, (f: ReturnType<typeof refundRetry>) => void]>([
    ['missing owned transaction', (f) => f.tx.transaction.findFirst.mockResolvedValue(null)],
    ['missing journal', (f) => f.tx.journal.findMany.mockResolvedValue([])],
    ['foreign journal', (f) => Object.assign(f.journal, { organizationId: 'foreign' })],
    [
      'duplicate top-up',
      (f) =>
        f.tx.journal.findMany.mockResolvedValue([f.journal, { ...f.journal, id: 'duplicate' }]),
    ],
    ['reversal', (f) => Object.assign(f.journal, { reversesId: 'original' })],
    ['already reversed', (f) => Object.assign(f.journal, { reversedBy: { id: 'reversal' } })],
    ['missing debit', (f) => f.journal.entries.shift()],
    ['extra leg', (f) => f.journal.entries.push(f.debit)],
    ['extra foreign leg', (f) => Object.assign(f.journal._count, { entries: 3 })],
    ['foreign wallet', (f) => Object.assign(f.walletCredit, { accountId: 'foreign' })],
    ['foreign wallet owner', (f) => Object.assign(f.walletCredit, { organizationId: 'foreign' })],
    ['wrong credit amount', (f) => Object.assign(f.walletCredit, { amountMinor: 2499n })],
    ['wrong debit amount', (f) => Object.assign(f.debit, { amountMinor: 2501n })],
    ['wrong debit currency', (f) => Object.assign(f.debit, { currency: 'USD' })],
    ['wrong clearing owner', (f) => Object.assign(f.debit.account, { organizationId: 'foreign' })],
    [
      'foreign clearing leg',
      (f) => {
        f.debit.organizationId = 'foreign';
        f.debit.account.organizationId = 'foreign';
      },
    ],
    ['debit to wallet', (f) => Object.assign(f.debit, { accountId: f.wallet.ledgerAccountId })],
    [
      'wrong clearing purpose',
      (f) => Object.assign(f.debit.account, { purpose: 'WALLET', accountType: 'LIABILITY' }),
    ],
    ['wrong direction', (f) => Object.assign(f.debit, { direction: 'CREDIT' })],
  ])('refuses %s before the hold or provider call', async (_, change) => {
    const f = refundRetry('REFUNDED');
    change(f);
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.place).not.toHaveBeenCalled();
    expect(f.provider.refund).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
    expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
  });

  it('keeps the hold if a different journal is returned after provider confirmation', async () => {
    const f = refundRetry('REFUNDED');
    f.tx.journal.findMany
      .mockResolvedValueOnce([f.journal])
      .mockResolvedValue([{ ...f.journal, id: 'changed' }]);
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.intent).toMatchObject({ status: 'CAPTURED', failureReason: 'REFUNDED_NOT_REVERSED' });
    expect(f.provider.refund).toHaveBeenCalledTimes(1);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
  });

  it('retries reconciliation without releasing the hold on ambiguous evidence', async () => {
    const f = recovery();
    f.intent.failureReason = 'REFUNDED_NOT_REVERSED';
    f.env.ECONOMIC_PAYMENT_RECONCILER_BACKOFF_SECONDS = 10;
    f.env.ECONOMIC_PAYMENT_RECONCILER_BACKOFF_MAX_SECONDS = 60;
    f.tx.journal.findMany.mockResolvedValue([f.journal, { ...f.journal, id: 'duplicate' }]);
    await expect(f.run()).resolves.toBe('retried');
    expect(f.tasks.retryLater).toHaveBeenCalledWith(f.task, 'APPLY_FAILED', 10, true);
    expect(f.getRefundStatus).not.toHaveBeenCalled();
    expect(f.provider.refund).not.toHaveBeenCalled();
    expect(f.ownership.finish).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
    expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
  });

  it('rechecks the legs on a known refund without asking the provider again', async () => {
    const f = refundRetry('REFUNDED');
    f.intent.failureReason = 'REFUNDED_NOT_REVERSED';
    f.walletCredit.currency = 'USD';
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.provider.refund).not.toHaveBeenCalled();
    expect(f.place).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
    expect(f.intent.failureReason).toBe('REFUNDED_NOT_REVERSED');
  });
});

describe('payment refund hold binding', () => {
  const terms = { ...defaultTerms, amountMinor: 200n };
  const crossed = { id: 'other-hold', reference: 'other-intent', amountMinor: 800n };

  function untouched(f: ReturnType<typeof refundRetry>, marker: string): void {
    expect(f.intent).toMatchObject({ status: 'CAPTURED', failureReason: marker });
    expect(f.ledger.post).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
    expect(f.tx.walletHold.updateMany).not.toHaveBeenCalled();
    expect(f.tx.paymentRefundDecline.createMany).not.toHaveBeenCalled();
    expect(f.reconciliation.close).not.toHaveBeenCalled();
  }

  it('rejects crossed funding before asking the provider', async () => {
    const f = refundRetry('REFUNDED', terms);
    f.tx.walletHold.findUnique.mockResolvedValueOnce({ ...f.hold, ...crossed });
    await expect(f.request()).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
    expect(f.provider.refund).not.toHaveBeenCalled();
    expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
    expect(f.reconciliation.open).not.toHaveBeenCalled();
  });

  describe.each(['FAILED', 'REFUNDED'] as const)('%s', (outcome) => {
    const declined = outcome === 'FAILED';
    const marker = declined ? 'REFUND_DECLINED_RELEASE_PENDING' : 'REFUNDED_NOT_REVERSED';

    it.each(['active', 'by ID'] as const)(
      'rejects crossed %s lookup and retries only the local effect',
      async (lookup) => {
        const f = refundRetry(outcome, terms);
        f.release.mockRestore();
        const other = { ...f.hold, ...crossed };
        if (lookup === 'active') f.tx.walletHold.findFirst.mockResolvedValueOnce(other);
        else f.tx.walletHold.findUnique.mockResolvedValueOnce(f.hold).mockResolvedValueOnce(other);
        await expect(f.request()).rejects.toMatchObject({
          code: declined ? 'BUSINESS_RULE_VIOLATION' : 'INTERNAL_ERROR',
        });
        untouched(f, marker);
        expect(f.keys.deleteMany).toHaveBeenCalledTimes(1);

        // The failed request released its claim. The retry can insert it again.
        f.keys.create.mockImplementationOnce(({ data }: { data: object }) =>
          Object.assign(f.row, data),
        );
        jest.spyOn(f.repository, 'recomputeFromLedger').mockResolvedValueOnce(f.before);
        const expectTerminal = async (): Promise<void> => {
          if (declined)
            await expect(f.request()).rejects.toMatchObject({ refusal: 'REFUND_DECLINED_EARLIER' });
          else
            await expect(f.request()).resolves.toMatchObject({
              reversalJournalId: f.reversal.id,
              amountMinor: terms.amountMinor.toString(),
            });
        };
        await expectTerminal();
        await expectTerminal();
        expect(f.intent.status).toBe(declined ? 'CAPTURED' : 'REFUNDED');
        expect(f.intent.failureReason).toBeNull();
        expect(f.provider.refund).toHaveBeenCalledTimes(1);
        expect(f.place).toHaveBeenCalledTimes(1);
        expect(f.ledger.post).toHaveBeenCalledTimes(1);
        expect(f.ledger.post).toHaveBeenCalledWith(
          f.tx,
          expect.objectContaining({
            transactionId: f.intent.transactionId,
            entries: ['DEBIT', 'CREDIT'].map((direction) =>
              expect.objectContaining({ direction, ...terms }),
            ),
          }),
          expect.any(String),
        );
        expect(f.tx.walletHold.updateMany).toHaveBeenCalledTimes(1);
        expect(f.tx.walletHold.updateMany).toHaveBeenCalledWith({
          where: f.hold,
          data: expect.objectContaining({ status: 'REFUNDED' }),
        });
        expect(f.ledger.reverse).toHaveBeenCalledTimes(declined ? 0 : 1);
        expect(f.reconciliation.close).toHaveBeenCalledTimes(1);
      },
    );
  });

  it('aborts the recording transaction if the hold changes after posting', async () => {
    const f = refundRetry('REFUNDED', terms);
    f.release.mockRestore();
    f.tx.walletHold.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(f.request()).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
    expect(f.ledger.post).toHaveBeenCalledTimes(1);
    expect(f.ledger.reverse).not.toHaveBeenCalled();
    expect(f.intent).toMatchObject({ status: 'CAPTURED', failureReason: 'REFUNDED_NOT_REVERSED' });
    expect(f.reconciliation.close).not.toHaveBeenCalled();
    expect(f.keys.deleteMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    null,
    { id: 'other-hold' },
    { reference: 'other-intent' },
    { amountMinor: 800n },
    { organizationId: 'other-tenant' },
    { walletId: 'other-wallet' },
    { currency: 'USD' },
    { referenceType: 'TRANSACTION' },
    { status: 'REFUNDED' },
  ])('refuses a changed field on either read %#', async (change) => {
    for (const byId of [false, true]) {
      const f = refundRetry('FAILED', terms);
      f.release.mockRestore();
      const bad = change && { ...f.hold, ...change };
      if (byId) f.tx.walletHold.findUnique.mockResolvedValueOnce(f.hold).mockResolvedValueOnce(bad);
      else f.tx.walletHold.findFirst.mockResolvedValueOnce(bad);
      await expect(f.request()).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
      untouched(f, 'REFUND_DECLINED_RELEASE_PENDING');
    }
  });

  it.each([
    ['REFUNDED', 'resolved_refunded'],
    ['DECLINED', 'resolved_declined'],
    ['NOT_FOUND', 'resolved_not_reached'],
  ] as const)(
    'keeps reconciliation pending until both reads match for %s',
    async (refund, resolution) => {
      const f = recovery('REFUND', terms);
      f.release.mockRestore();
      f.getRefundStatus.mockResolvedValue({ ...f.confirmed, refund });
      const other = { ...f.hold, ...crossed };
      const { findFirst, findUnique } = f.tx.walletHold;
      findFirst
        .mockResolvedValueOnce(other)
        .mockResolvedValueOnce(f.hold)
        .mockResolvedValueOnce({ ...f.hold, id: other.id });
      findUnique.mockResolvedValueOnce(other);
      for (const attempt of [1, 2, 3]) {
        await expect(f.run()).resolves.toBe('retried');
        expect(f.tasks.retryLater).toHaveBeenCalledTimes(attempt);
        untouched(f, REFUND_UNKNOWN);
        expect(f.ownership.finish).not.toHaveBeenCalled();
        expect(f.tasks.recordOutcome).not.toHaveBeenCalled();
      }
      jest.spyOn(f.repository, 'recomputeFromLedger').mockResolvedValueOnce(f.before);
      await expect(f.run()).resolves.toBe(resolution);
      expect(f.ledger.post).toHaveBeenCalledTimes(1);
      expect(f.ledger.reverse).toHaveBeenCalledTimes(refund === 'REFUNDED' ? 1 : 0);
      expect(f.ownership.finish).toHaveBeenCalledTimes(1);
      expect(f.provider.refund).not.toHaveBeenCalled();
    },
  );
});

describe('refund identity', () => {
  it.each([null, '', 'sample-intent', 'mock_other', 'mock_sample-intent_extra'])(
    'blocks invalid references before holding money or asking the provider %#',
    async (providerReference) => {
      const f = refundRetry('REFUNDED');
      Object.assign(f.intent, { providerReference });
      await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(f.lockIntent).not.toHaveBeenCalled();
      expect(f.place).not.toHaveBeenCalled();
      expect(f.provider.refund).not.toHaveBeenCalled();
      expect(f.keys.updateMany).not.toHaveBeenCalled();
      expect(f.ledger.enqueue).not.toHaveBeenCalled();
    },
  );

  it('refuses a changed canonical reference at the refund lock', async () => {
    const f = refundRetry('REFUNDED');
    f.tx.paymentIntent.findUniqueOrThrow.mockResolvedValueOnce({
      ...f.intent,
      providerReference: 'mock_sample-intent_fail-refund:NOT_PERMITTED',
    });
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.place).not.toHaveBeenCalled();
    expect(f.provider.refund).not.toHaveBeenCalled();
  });

  it('keeps the hold when the reference changes during the provider call', async () => {
    const f = refundRetry('REFUNDED');
    f.provider.refund.mockImplementation(async () => {
      f.intent.providerReference = 'mock_other';
      return { ...operatorAttempt, outcome: 'REFUNDED' };
    });
    await expect(f.request()).rejects.toBeInstanceOf(RastaError);
    expect(f.place).toHaveBeenCalledTimes(1);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
    expect(f.keys.updateMany).not.toHaveBeenCalled();
  });

  it.each([{ provider: 'foreign' }, { simulated: false }])(
    'rejects persisted provider terms %j before refund or status',
    async (change) => {
      const f = recovery();
      Object.assign(f.intent, change);
      f.provider.simulated = f.intent.simulated;
      f.intent.failureReason = null;
      await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(f.place).not.toHaveBeenCalled();
      expect(f.provider.refund).not.toHaveBeenCalled();
      f.intent.failureReason = 'REFUND_UNKNOWN';
      await f.escalated('PROVIDER_MISMATCH');
      expect(f.getRefundStatus).not.toHaveBeenCalled();
      expect(f.ledger.enqueue).toHaveBeenCalledTimes(1);
      const event = paymentReconciliationEscalatedPayload.parse(
        f.ledger.enqueue.mock.calls[0]?.[1].payload,
      );
      expect(event).toMatchObject({
        organizationId,
        provider: f.intent.provider,
        simulated: f.intent.simulated,
        lastOutcome: 'PROVIDER_MISMATCH',
      });
    },
  );

  it.each([{ id: 'other-wallet' }, { organizationId: 'other-org' }, { currency: 'USD' }])(
    'refuses wallet %j before either provider call and under lock',
    async (change) => {
      const f = recovery();
      Object.assign(f.wallet, change);
      f.intent.failureReason = null;
      await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(f.lock).toHaveBeenCalledWith(f.tx, [walletId], organizationId);
      expect(f.place).not.toHaveBeenCalled();
      expect(f.provider.refund).not.toHaveBeenCalled();
      f.intent.failureReason = 'REFUND_UNKNOWN';
      await f.escalated('WALLET_MISMATCH');
      expect(f.getRefundStatus).not.toHaveBeenCalled();

      const swapped = recovery();
      swapped.lock.mockResolvedValueOnce([{ ...swapped.wallet, ...change }]);
      await swapped.escalated('WALLET_MISMATCH');
      expect(swapped.getRefundStatus).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['FAILED', 'REFUNDED'] as const)(
    'keeps the hold if provider identity changed during refund (%s)',
    async (outcome) => {
      const f = refundRetry(outcome);
      f.provider.refund.mockImplementation(async () => {
        f.intent.provider = 'foreign';
        return { ...operatorAttempt, outcome };
      });
      await expect(f.request()).rejects.toBeInstanceOf(RastaError);
      expect(f.place).toHaveBeenCalledTimes(1);
      expect(f.release).not.toHaveBeenCalled();
      expect(f.ledger.reverse).not.toHaveBeenCalled();
      expect(f.intent.failureReason).toBe('REFUND_REQUESTED');
    },
  );

  it.each([
    { change: { provider: 'foreign' }, outcome: 'PROVIDER_MISMATCH' },
    { change: { simulated: false }, outcome: 'PROVIDER_MISMATCH' },
    { change: { providerReference: 'other-reference' }, outcome: 'INTENT_MISMATCH' },
    { change: { amountMinor: 1n }, outcome: 'INTENT_MISMATCH' },
  ])(
    'escalates $outcome when the status answer belongs to a different target',
    async ({ change, outcome }) => {
      const f = recovery();
      f.getRefundStatus.mockImplementation(async () => {
        Object.assign(f.intent, change);
        return f.confirmed;
      });
      await f.escalated(outcome);
      expect(f.getRefundStatus).toHaveBeenCalledTimes(1);
    },
  );

  it('escalates when the payment disappears from the tenant before the lock', async () => {
    const f = recovery();
    f.lockIntent.mockResolvedValueOnce(undefined);
    await f.escalated('INTENT_MISMATCH');
    expect(f.getRefundStatus).toHaveBeenCalledTimes(1);
    expect(f.lock).not.toHaveBeenCalled();
  });

  it('never asks a live adapter to resolve a simulated refund', async () => {
    const f = recovery();
    f.provider.simulated = false;
    await f.escalated('PROVIDER_MISMATCH');
    expect(f.getRefundStatus).not.toHaveBeenCalled();
  });

  it('does not disclose a foreign intent through an escalation event', async () => {
    const f = recovery();
    f.intent.organizationId = 'other-org';
    await f.escalated('INTENT_NOT_FOUND');
    expect(f.getRefundStatus).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
  });

  it('checks a known refund before reversal even without a status call', async () => {
    const f = recovery();
    f.intent.failureReason = 'REFUNDED_NOT_REVERSED';
    f.intent.simulated = false;
    await f.escalated('PROVIDER_MISMATCH');
    expect(f.getRefundStatus).not.toHaveBeenCalled();
  });

  it('keeps the hold when the refund status is nonsimulated', async () => {
    const r = recovery();
    r.getRefundStatus.mockResolvedValue({ ...r.confirmed, simulated: false });
    await r.escalated('PROVIDER_MISMATCH');
  });

  it('keeps the hold if the locked wallet changes after the refund call', async () => {
    const f = refundRetry('REFUNDED');
    f.provider.refund.mockImplementation(async () => {
      f.wallet.currency = 'USD';
      return { ...operatorAttempt, outcome: 'REFUNDED' };
    });
    await expect(f.request()).rejects.toBeInstanceOf(RastaError);
    expect(f.provider.refund).toHaveBeenCalledTimes(1);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
  });

  it('recovers the mock refund under the tenant wallet lock', async () => {
    const f = recovery();
    await expect(f.run()).resolves.toBe('resolved_refunded');
    expect(f.getRefundStatus).toHaveBeenCalledTimes(1);
    expect(f.lock).toHaveBeenCalledWith(f.tx, [walletId], organizationId);
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.ledger.reverse).toHaveBeenCalledTimes(1);
    expect(f.ownership.finish).toHaveBeenCalledTimes(1);
    expect(f.ownership.escalate).not.toHaveBeenCalled();
  });
});

const source = topUpJournal(
  organizationId,
  'sample-account',
  'sample-transaction',
  'sample-journal',
);

const [credit, debit] = source.entries;
const corruptSources = [
  { defect: 'missing', rows: [] },
  { defect: 'foreign journal', rows: [{ ...source, organizationId: 'other' }] },
  { defect: 'duplicate', rows: [source, { ...source, id: 'duplicate' }] },
  {
    defect: 'duplicate with missing legs',
    rows: [source, { ...source, id: 'duplicate', entries: [] }],
  },
  { defect: 'different transaction', rows: [{ ...source, transactionId: 'other' }] },
  { defect: 'reversal', rows: [{ ...source, reversesId: 'other' }] },
  { defect: 'already reversed', rows: [{ ...source, reversedBy: { id: 'other' } }] },
  { defect: 'extra foreign leg', rows: [{ ...source, _count: { entries: 3 } }] },
  { defect: 'missing clearing leg', rows: [{ ...source, entries: [credit] }] },
  {
    defect: 'wrong wallet',
    rows: [{ ...source, entries: [{ ...credit, accountId: 'other' }, debit] }],
  },
  {
    defect: 'foreign wallet owner',
    rows: [
      {
        ...source,
        entries: [{ ...credit, account: { ...credit.account, organizationId: 'other' } }, debit],
      },
    ],
  },
  {
    defect: 'foreign clearing owner',
    rows: [
      {
        ...source,
        entries: [
          credit,
          {
            ...debit,
            organizationId: 'other',
            account: { ...debit.account, organizationId: 'other' },
          },
        ],
      },
    ],
  },
  {
    defect: 'wrong clearing purpose',
    rows: [
      {
        ...source,
        entries: [credit, { ...debit, account: { ...debit.account, purpose: 'REWARD_EXPENSE' } }],
      },
    ],
  },
  {
    defect: 'wrong direction',
    rows: [{ ...source, entries: [credit, { ...debit, direction: 'CREDIT' }] }],
  },
  {
    defect: 'wrong currency',
    rows: [{ ...source, entries: [{ ...credit, currency: 'USD' }, debit] }],
  },
  {
    defect: 'unbalanced amount',
    rows: [{ ...source, entries: [credit, { ...debit, amountMinor: 1n }] }],
  },
  {
    defect: 'balanced wrong amount',
    rows: [{ ...source, entries: source.entries.map((entry) => ({ ...entry, amountMinor: 1n })) }],
  },
];

it.each(corruptSources)('rejects $defect when recovering a captured payment', async ({ rows }) => {
  const f = retry('purged', 'CAPTURED');
  f.tx.journal.findMany.mockResolvedValue(rows);
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
  expect(f.credit).not.toHaveBeenCalled();
  expect(f.ledger.enqueue).not.toHaveBeenCalled();
  expect(f.provider.capture).not.toHaveBeenCalled();
});

it('keeps a confirmed refund unresolved when the posted clearing credit is wrong', async () => {
  const f = refundRetry('REFUNDED');
  const reversal = refundJournal(
    source,
    'sample-reversal',
    'Refund of payment sample-intent: sample refund',
  );
  const [clearing, wallet] = reversal.entries;
  f.tx.journal.findMany
    .mockResolvedValueOnce([source])
    .mockResolvedValueOnce([source])
    .mockResolvedValue([
      { ...source, reversedBy: { id: reversal.id } },
      { ...reversal, entries: [{ ...clearing, accountId: 'other' }, wallet] },
    ]);
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.ledger.reverse).toHaveBeenCalledTimes(1);
  expect(f.intent.status).toBe('CAPTURED');
  expect(f.intent.failureReason).toBe(REFUNDED_NOT_REVERSED);
  expect(f.keys.updateMany).not.toHaveBeenCalled();
  expect(f.ledger.enqueue).toHaveBeenCalledTimes(1);
  expect(f.ledger.enqueue).toHaveBeenCalledWith(
    f.tx,
    expect.objectContaining({
      organizationId,
      eventName: ECONOMIC_EVENTS.PAYMENT_REFUND_UNRECONCILED,
    }),
  );
});

function expectNoRecording(f: ReturnType<typeof refundRetry>): void {
  expect(f.release).not.toHaveBeenCalled();
  expect(f.ledger.reverse).not.toHaveBeenCalled();
  expect(f.intent.status).toBe('CAPTURED');
  expect(f.keys.updateMany).not.toHaveBeenCalled();
}

it.each(corruptSources)('blocks $defect before a hold or provider dispatch', async ({ rows }) => {
  const f = refundRetry('REFUNDED');
  f.tx.journal.findMany.mockResolvedValue(rows);
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.tx.journal.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        organizationId,
        transactionId: source.transactionId,
        journalType: { in: ['WALLET_TOP_UP', 'REVERSAL'] },
      },
      take: 3,
    }),
  );
  expect(f.place).not.toHaveBeenCalled();
  expect(f.provider.refund).not.toHaveBeenCalled();
  expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
  expect(f.ledger.enqueue).not.toHaveBeenCalled();
  expectNoRecording(f);
});

it.each([
  ...corruptSources,
  {
    defect: 'replacement clearing account',
    rows: [{ ...source, entries: [credit, { ...debit, accountId: 'replacement' }] }],
  },
  { defect: 'replacement journal', rows: [{ ...source, id: 'replacement' }] },
])('rechecks $defect under the recording lock after provider confirmation', async ({ rows }) => {
  const f = refundRetry('REFUNDED');
  f.tx.journal.findMany.mockResolvedValueOnce([source]).mockResolvedValue(rows);
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.place).toHaveBeenCalledTimes(1);
  expect(f.provider.refund).toHaveBeenCalledTimes(1);
  expect(f.lock).toHaveBeenCalledTimes(2);
  expect(f.lock.mock.invocationCallOrder[1]).toBeLessThan(
    f.tx.journal.findMany.mock.invocationCallOrder[1] ?? 0,
  );
  expect(f.intent.failureReason).toBe(REFUNDED_NOT_REVERSED);
  expect(f.ledger.enqueue).toHaveBeenCalledTimes(1);
  expect(f.ledger.enqueue).toHaveBeenCalledWith(
    f.tx,
    expect.objectContaining({
      organizationId,
      eventName: ECONOMIC_EVENTS.PAYMENT_REFUND_UNRECONCILED,
    }),
  );
  expectNoRecording(f);
});

it.each([false, true])(
  'requires a settled owned transaction (after dispatch = %s)',
  async (after) => {
    const f = refundRetry('REFUNDED');
    if (after) f.tx.transaction.findFirst.mockResolvedValueOnce({ id: source.transactionId });
    f.tx.transaction.findFirst.mockResolvedValue(null);
    await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(f.provider.refund).toHaveBeenCalledTimes(Number(after));
    expect(f.tx.transaction.findFirst).toHaveBeenLastCalledWith({
      where: {
        organizationId,
        id: source.transactionId,
        counterpartyOrganizationId: null,
        transactionType: 'WALLET_TOP_UP',
        status: 'SETTLED',
        sourceType: 'PAYMENT_INTENT',
        sourceReference: f.intent.id,
        grossAmountMinor: f.intent.amountMinor,
        netAmountMinor: f.intent.amountMinor,
        commissionAmountMinor: 0n,
        currency: f.intent.currency,
      },
      select: { id: true },
    });
    expectNoRecording(f);
  },
);

it.each([false, true])('rejects a mismatched hold (after dispatch = %s)', async (after) => {
  const f = refundRetry('REFUNDED');
  const lookup = after ? f.tx.walletHold.findFirst : f.tx.walletHold.findUnique;
  lookup.mockResolvedValue({ ...f.hold, amountMinor: 1n });
  await expect(f.request()).rejects.toMatchObject({
    code: after ? 'INTERNAL_ERROR' : 'BUSINESS_RULE_VIOLATION',
  });
  expect(f.provider.refund).toHaveBeenCalledTimes(Number(after));
  expectNoRecording(f);
});

it('rechecks a pending reversal without another provider call', async () => {
  const f = refundRetry('REFUNDED');
  f.intent.failureReason = REFUNDED_NOT_REVERSED;
  f.tx.journal.findMany.mockResolvedValue([]);
  await expect(f.request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(f.place).not.toHaveBeenCalled();
  expect(f.provider.refund).not.toHaveBeenCalled();
  expect(f.ledger.enqueue).not.toHaveBeenCalled();
  expectNoRecording(f);
});

describe('POST /v1/payment-intents/:id/refund/receipt', () => {
  let app: INestApplication<Server>;
  let f: ReturnType<typeof refundRetry>;
  let caller = creator;
  const lookup = (id = f.intent.id) =>
    request(app.getHttpServer()).post(`/v1/payment-intents/${id}/refund/receipt`);
  const read = (reason = refundReason, id = f.intent.id) =>
    lookup(id).set('Idempotency-Key', refundKey).send({ reason });

  beforeEach(async () => {
    f = refundRetry('REFUNDED');
    caller = { ...creator, roles: ['SYSTEM_ADMIN'] };
    const moduleRef = await Test.createTestingModule({
      controllers: [PaymentController],
      providers: [
        RolesGuard,
        { provide: PaymentService, useValue: f.payments },
        { provide: IdempotencyStore, useValue: f.store },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI });
    app.use((_req: Request, _res: Response, next: NextFunction) => runWithContext(caller, next));
    app.useGlobalGuards(app.get(RolesGuard));
    app.useGlobalFilters(
      new AllExceptionsFilter({
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
      } as unknown as Logger),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  // Take the baseline after the command or reconciler has done its own work.
  function watchEffects(): () => void {
    const effects = [
      jest.spyOn(f.store, 'run'),
      jest.spyOn(f.payments, 'refund'),
      f.keys.create,
      f.keys.updateMany,
      f.keys.deleteMany,
      f.lockIntent,
      f.lock,
      f.tx.paymentIntent.update,
      f.place,
      f.provider.refund,
      f.release,
      f.tx.walletHold.updateMany,
      f.tx.transaction.create,
      f.ledger.post,
      f.ledger.reverse,
      f.ledger.enqueue,
      ...Object.values(f.reconciliation),
    ];
    const before = effects.map((effect) => effect.mock.calls.length);
    return () => effects.forEach((effect, i) => expect(effect).toHaveBeenCalledTimes(before[i]));
  }

  it('repeats only the verified simulated receipt after subsequent wallet activity', async () => {
    const original = await f.request();
    const unchanged = watchEffects();
    Object.assign(f.wallet, { ledgerBalanceMinor: 999999n, availableBalanceMinor: 999999n });
    for (const role of ['SYSTEM_ADMIN', 'UNION_ADMIN']) {
      caller = { ...creator, roles: [role] };
      const response = await read(`  ${refundReason}  `)
        .expect(200)
        .expect('Cache-Control', 'no-store');
      expect(response.body).toStrictEqual({
        paymentIntentId: f.intent.id,
        reversalJournalId: f.reversal.id,
        amountMinor: f.intent.amountMinor.toString(),
        currency: f.intent.currency,
        provider: 'mock',
        simulated: true,
        refundedAt: original.refundedAt,
      });
    }
    expect(f.keys.findUnique).toHaveBeenCalledWith({
      where: {
        organizationId_endpoint_key: {
          organizationId,
          endpoint: 'POST /v1/payment-intents/:id/refund',
          key: refundKey,
        },
      },
    });
    f.once();
    unchanged();
  });

  it.each(['REFUND_DECLINED', 'REFUND_DECLINED_EARLIER'])(
    'recovers the recorded 422 for %s without releasing another hold',
    async (refusal) => {
      f.provider.refund.mockResolvedValue({ ...operatorAttempt, outcome: 'FAILED' });
      if (refusal === 'REFUND_DECLINED_EARLIER')
        f.intent.failureReason = 'REFUND_DECLINED_RELEASE_PENDING';
      await expect(f.request()).rejects.toMatchObject({ refusal });
      const unchanged = watchEffects();
      const decline = await read().expect(422);
      expect(decline.body.code).toBe('BUSINESS_RULE_VIOLATION');
      expect(decline.text).not.toContain(refundReason);
      expect(decline.text).not.toContain(refundKey);
      await read().expect(422);
      await read('different reason').expect(409);
      const other = refusal === 'REFUND_DECLINED' ? 'REFUND_DECLINED_EARLIER' : 'REFUND_DECLINED';
      f.keys.findUnique.mockResolvedValueOnce({ ...f.row, responseBody: { refusal: other } });
      await read().expect(500);
      f.wallet.organizationId = 'ORG_2';
      await read().expect(404);
      unchanged();
    },
  );

  it.each(['REFUND_REQUESTED', 'REFUND_DECLINED_RELEASE_PENDING'])(
    'leaves %s untouched when no outcome was recorded',
    async (marker) => {
      f.intent.failureReason = marker;
      f.keys.findUnique.mockResolvedValue(null);
      const unchanged = watchEffects();
      await read().expect(404);
      unchanged();
    },
  );

  it.each([REFUND_UNKNOWN, REFUNDED_NOT_REVERSED])(
    'never resumes %s or attributes later reconciliation to the lost key',
    async (marker) => {
      const worker = recoveryWorker(f, 'REFUND');
      f.intent.failureReason = marker;
      f.keys.findUnique.mockResolvedValue(null);
      const pending = watchEffects();
      await read().expect(404);
      await read().expect(404);
      expect(worker.getRefundStatus).not.toHaveBeenCalled();
      pending();
      await expect(worker.run()).resolves.toBe('resolved_refunded');
      expect(f.intent.status).toBe('REFUNDED');
      const reconciled = watchEffects();
      await read().expect(404);
      expect(worker.getRefundStatus).toHaveBeenCalledTimes(marker === REFUND_UNKNOWN ? 1 : 0);
      reconciled();
    },
  );

  it('rejects actor, intent, body and tenant mismatches without exposing the receipt', async () => {
    await f.request();
    const unchanged = watchEffects();
    caller = { ...caller, organizationId: 'ORG_2', organizationIds: ['ORG_2'] };
    await read().expect(404);
    expect(f.keys.findUnique).not.toHaveBeenCalled();
    caller = { ...creator, roles: ['SYSTEM_ADMIN'], subject: 'other-user' };
    await read().expect(409);
    caller = { ...caller, subject: creator.subject, issuer: 'other-issuer' };
    await read().expect(409);
    caller = { ...creator, roles: ['SYSTEM_ADMIN'] };
    f.tx.paymentIntent.findUnique.mockResolvedValueOnce({ ...f.intent, id: 'another-intent' });
    await read(refundReason, 'another-intent').expect(409);
    await read('different reason').expect(409);
    f.wallet.organizationId = 'ORG_2';
    await read().expect(404);
    unchanged();
  });

  it('does not trust an intent alone, an expired or incomplete key, or inconsistent evidence', async () => {
    const original = await f.request();
    const unchanged = watchEffects();
    for (const patch of [
      { state: 'IN_PROGRESS' },
      { expiresAt: new Date(0) },
      { claimToken: null },
      { claimToken: String(f.row.claimToken).split(':')[0] },
    ]) {
      f.keys.findUnique.mockResolvedValueOnce({ ...f.row, ...patch });
      await read().expect(404);
    }
    f.keys.findUnique.mockResolvedValueOnce({ ...f.row, actorHash: null });
    await read().expect(409);
    f.keys.findUnique.mockResolvedValueOnce({
      ...f.row,
      responseBody: {
        ...original,
        balances: { ...original.balances, ledgerBalanceMinor: '11', availableBalanceMinor: '11' },
      },
    });
    await read().expect(500);
    f.reversal.reversalReason = 'different reason';
    await read().expect(500);
    unchanged();
  });

  it('applies refund roles, auditor exclusion and strict validation before any lookup', async () => {
    const unchanged = watchEffects();
    for (const roles of [['ORGANIZATION_ADMIN'], ['AUDITOR'], ['UNION_ADMIN', 'AUDITOR']]) {
      caller = { ...creator, roles };
      await read().expect(403);
    }
    caller = { ...creator, roles: ['SYSTEM_ADMIN'] };
    await lookup().send({ reason: refundReason }).expect(400);
    await lookup().set('Idempotency-Key', 'short').send({ reason: refundReason }).expect(400);
    await lookup()
      .set('Idempotency-Key', refundKey)
      .send({ reason: refundReason, extra: true })
      .expect(400);
    await read('   ').expect(400);
    await read('x'.repeat(501)).expect(400);
    expect(f.tx.paymentIntent.findUnique).not.toHaveBeenCalled();
    expect(f.keys.findUnique).not.toHaveBeenCalled();
    unchanged();
  });
});

it('replays only the original refund snapshot after later wallet activity', async () => {
  const { request, once, keys, row, wallet, tx, ledger } = refundRetry('REFUNDED');
  tx.journal.findMany.mockResolvedValueOnce([{ ...source, entries: [debit, credit] }]);
  const first = await request();
  expect(tx.journal.findMany).toHaveBeenCalledTimes(3);
  expect(ledger.reverse).toHaveBeenCalledWith(
    tx,
    source.id,
    expect.any(String),
    expect.any(String),
  );
  for (const phase of [1, 2, 3]) {
    expect(tx.journal.findMany).toHaveBeenNthCalledWith(
      phase,
      expect.objectContaining({
        where: {
          organizationId,
          transactionId: source.transactionId,
          journalType: { in: ['WALLET_TOP_UP', 'REVERSAL'] },
        },
        take: 3,
        select: expect.objectContaining({
          _count: { select: { entries: true } },
          entries: expect.objectContaining({
            where: { organizationId: { in: [organizationId, platformId] } },
          }),
        }),
      }),
    );
  }
  expect(first.balances).toEqual({
    ledgerBalanceMinor: '10',
    availableBalanceMinor: '10',
    pendingBalanceMinor: '0',
  });
  Object.assign(wallet, { ledgerBalanceMinor: 999999n, availableBalanceMinor: 999999n });
  await expect(request()).resolves.toStrictEqual(first);
  await expect(request({ ...creator, subject: 'different-subject' })).rejects.toMatchObject({
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
  await expect(request(creator, 'changed reason')).rejects.toMatchObject({
    code: 'IDEMPOTENCY_KEY_REUSED',
  });

  const substituted = {
    ...first,
    balances: { ...first.balances, ledgerBalanceMinor: '999999', availableBalanceMinor: '999999' },
  };
  const decline = { responseStatus: 422, responseBody: { refusal: 'REFUND_DECLINED' } };
  for (const patch of [
    { responseBody: substituted },
    { responseBody: substituted, claimToken: null },
    decline,
    { ...decline, claimToken: String(row.claimToken).split(':')[0] },
  ]) {
    keys.findUnique.mockResolvedValueOnce({ ...row, ...patch });
    await expect(request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  }
  await expect(request()).resolves.toStrictEqual(first);
  expect(keys.updateMany).toHaveBeenCalledTimes(1);
  expect(keys.deleteMany).not.toHaveBeenCalled();
  once();
});

it('replays only the authenticated decline without placing or releasing a second hold', async () => {
  const { request, once, keys, row, intent } = refundRetry('FAILED');
  const decline = { code: 'BUSINESS_RULE_VIOLATION', refusal: 'REFUND_DECLINED' };
  await expect(request()).rejects.toMatchObject(decline);
  const writes = keys.updateMany.mock.calls.length;
  const releases = keys.deleteMany.mock.calls.length;
  await expect(request()).rejects.toMatchObject(decline);
  await expect(request({ ...creator, subject: 'different-subject' })).rejects.toMatchObject({
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
  keys.findUnique.mockResolvedValueOnce({
    ...row,
    responseBody: { refusal: 'REFUND_DECLINED_EARLIER' },
  });
  await expect(request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  keys.findUnique.mockResolvedValueOnce({ ...row, claimToken: null });
  await expect(request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  await expect(request()).rejects.toMatchObject(decline);
  intent.provider = 'other';
  await expect(request()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(keys.updateMany).toHaveBeenCalledTimes(writes);
  expect(keys.deleteMany).toHaveBeenCalledTimes(releases);
  once();
});

describe('in-process payment callback', () => {
  const providerTimeoutMs = 100;

  function delivery(
    f: Omit<ReturnType<typeof retry>, 'request'>,
    kind: ClaimedTask['kind'],
    mock: MockPaymentProvider,
  ) {
    Object.assign(f.env, {
      NODE_ENV: 'test',
      ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS: providerTimeoutMs,
    });
    const worker = recoveryWorker(f, kind, mock);
    const context = createSystemContext({ correlationId: 'local-callback', organizationId });
    const notice = {
      organizationId,
      paymentIntentId: f.intent.id,
      providerReference: f.intent.providerReference,
      outcome: 'DECLINED',
      amountMinor: '1',
    };
    const deliver = (body: unknown = notice, actor = context) =>
      runWithContext(actor, () => worker.reconciler.reconcileLocalCallback(worker.task, body));
    return { ...worker, notice, deliver, context };
  }

  it('settles delayed compensation once without crediting a failed top-up', async () => {
    const store = new MockPaymentProviderFixtureStore();
    const f = freshTopUp(new MockPaymentProvider(0, store));
    f.tx.transaction.create.mockRejectedValueOnce(
      RastaError.internal('sample capture write failure'),
    );
    const request = () => f.request(creator, '2500', lostRefund);
    await expect(request()).rejects.toMatchObject(unresolvedTopUp);
    await expect(request()).rejects.toMatchObject(unresolvedTopUp);
    expect(f.intent.failureReason).toBe(CAPTURED_REFUND_UNKNOWN);

    const replacement = new MockPaymentProvider(0, store);
    const lookup = jest.spyOn(replacement, 'getRefundStatus');
    const worker = delivery(f, 'UNCREDITED_REFUND', replacement);
    await expect(worker.deliver()).resolves.toBe('resolved_uncredited');
    await expect(request()).resolves.toMatchObject({ status: 'FAILED', balances: null });
    await expect(worker.deliver()).resolves.toBe('noop');
    expectSingleFailure(f, 'CAPTURE_NOT_CREDITED');
    expect(store.refundCount).toBe(1);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(worker.ownership.finish).toHaveBeenCalledTimes(1);
    expect(worker.tasks.recordOutcome).toHaveBeenCalledTimes(1);
  });

  it('bounds a late status read and requires fresh, matching evidence before posting once', async () => {
    const store = new MockPaymentProviderFixtureStore();
    const { mock, status } = await recordedRefund(new MockPaymentProvider(0, store));
    const f = recovery('REFUND', originalTerms);
    const worker = delivery(f, 'REFUND', mock);
    const slow = new MockPaymentProvider(providerTimeoutMs * 2, store);
    const lookup = jest
      .spyOn(mock, 'getRefundStatus')
      .mockImplementationOnce((query) => slow.getRefundStatus(query))
      .mockResolvedValueOnce({
        ...worker.query,
        ...status,
        amountMinor: originalTerms.amountMinor + 1n,
      });
    const authorize = jest.spyOn(mock, 'authorize');
    const capture = jest.spyOn(mock, 'capture');
    const refund = jest.spyOn(mock, 'refund');

    jest.useFakeTimers();
    try {
      const completed = jest.fn();
      const first = worker.deliver().then(completed);
      await jest.advanceTimersByTimeAsync(providerTimeoutMs);
      expect(completed).toHaveBeenCalledWith('noop');
      await first;
      expect(lookup).toHaveBeenCalledTimes(1);
      // The late positive answer cannot revive a finished callback.
      await jest.advanceTimersByTimeAsync(providerTimeoutMs);
    } finally {
      jest.useRealTimers();
    }

    await expect(worker.deliver()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(f.intent.failureReason).toBe(REFUND_UNKNOWN);
    expect(worker.tasks.retryLater).not.toHaveBeenCalled();
    expect(worker.ownership.finish).not.toHaveBeenCalled();
    expect(worker.ownership.escalate).not.toHaveBeenCalled();
    expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();

    await expect(worker.deliver()).resolves.toBe('resolved_refunded');
    await expect(worker.deliver()).resolves.toBe('noop');
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(worker.tasks.recordOutcome).toHaveBeenCalledTimes(1);
    expect(worker.ownership.finish).toHaveBeenCalledTimes(1);
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.ledger.reverse).toHaveBeenCalledTimes(1);
    expect(f.credit).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(refund).not.toHaveBeenCalled();
    expect(store.refundCount).toBe(1);
  });

  it('posts one balanced reversal across lease loss, redelivery and late duplicates', async () => {
    const store = new MockPaymentProviderFixtureStore();
    const { mock } = await recordedRefund(new MockPaymentProvider(0, store));
    const f = refundRetry('REFUNDED', originalTerms);
    f.intent.failureReason = REFUND_UNKNOWN;
    // LedgerService.post registers its metrics with the managed transaction.
    Object.assign(f.prisma, { transaction: withCommitReporting(f.prisma.client).$transaction });
    const repository = {
      findJournalForReversal: jest.fn().mockResolvedValue(f.journal),
      findReversalOf: jest.fn().mockResolvedValue(null),
      createJournal: jest.fn(),
      createEntries: jest.fn(),
    };
    const ledger = new LedgerService(
      repository as unknown as ConstructorParameters<typeof LedgerService>[0],
      f.prisma,
      f.env,
      {} as ConstructorParameters<typeof LedgerService>[3],
    );
    jest.spyOn(ledger, 'enqueue').mockImplementation(f.ledger.enqueue);
    f.ledger.reverse.mockImplementation(async (...args: Parameters<LedgerService['reverse']>) => {
      const posted = await ledger.reverse(...args);
      f.reversal.id = posted.id;
      f.reversal.reversalReason = args[2];
      return posted;
    });

    const worker = delivery(f, 'REFUND', mock);
    worker.ownership.verify.mockResolvedValueOnce(false);
    await expect(worker.deliver()).resolves.toBe('lost_lease');
    expect(f.release).not.toHaveBeenCalled();
    await expect(worker.deliver()).resolves.toBe('resolved_refunded');
    await expect(worker.deliver()).resolves.toBe('noop');
    expect(f.intent.status).toBe('REFUNDED');
    expect(worker.ownership.finish).toHaveBeenCalledTimes(1);
    expect(worker.tasks.recordOutcome).toHaveBeenCalledTimes(1);
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(store.refundCount).toBe(1);
    expect(f.credit).not.toHaveBeenCalled();
    expect(repository.createJournal).toHaveBeenCalledTimes(1);
    expect(repository.createJournal).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({
        journalType: 'REVERSAL',
        reversesId: f.journal.id,
        organizationId,
      }),
      undefined,
    );
    expect(repository.createEntries).toHaveBeenCalledTimes(1);
    expect(repository.createEntries).toHaveBeenCalledWith(f.tx, [
      expect.objectContaining({
        ...originalTerms,
        direction: 'CREDIT',
        organizationId: platformId,
        accountId: f.debit.accountId,
      }),
      expect.objectContaining({
        ...originalTerms,
        direction: 'DEBIT',
        organizationId,
        accountId: f.wallet.ledgerAccountId,
      }),
    ]);
  });

  it('rejects invalid routing, caller and environment before asking for evidence', async () => {
    const { mock } = await recordedRefund(
      new MockPaymentProvider(0, new MockPaymentProviderFixtureStore()),
    );
    const lookup = jest.spyOn(mock, 'getRefundStatus');
    const f = recovery('REFUND', originalTerms);
    const { notice, context, deliver, ownership } = delivery(f, 'REFUND', mock);
    const forbidden = { code: 'FORBIDDEN', message: RastaError.forbidden().message };
    for (const body of [
      null,
      {},
      { ...notice, organizationId: 'other' },
      { ...notice, paymentIntentId: 'other' },
      { ...notice, providerReference: 'mock_other' },
    ]) {
      await expect(deliver(body)).rejects.toMatchObject(forbidden);
    }
    await expect(deliver(notice, creator)).rejects.toMatchObject(forbidden);
    await expect(deliver(notice, { ...context, roles: [] })).rejects.toMatchObject(forbidden);
    await expect(deliver(notice, { ...context, organizationId: 'other' })).rejects.toMatchObject(
      forbidden,
    );
    Object.assign(f.env, { NODE_ENV: 'production' });
    await expect(deliver()).rejects.toMatchObject(forbidden);
    expect(f.tx.paymentIntent.findUnique).not.toHaveBeenCalled();
    Object.assign(f.env, { NODE_ENV: 'test' });
    f.intent.providerReference = 'mock_other';
    await expect(deliver()).rejects.toMatchObject(forbidden);
    expect(lookup).not.toHaveBeenCalled();
    expect(ownership.escalate).not.toHaveBeenCalled();
    expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
  });

  it('requires an explicit fixture with the original tenant even for identical references', async () => {
    const foreign = new MockPaymentProvider(0, new MockPaymentProviderFixtureStore());
    await recordedRefund(foreign, 'other');
    const ordinary = await recordedRefund();
    const f = recovery('REFUND', originalTerms);
    for (const mock of [foreign, ordinary.mock]) {
      const worker = delivery(f, 'REFUND', mock);
      await expect(worker.deliver()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(f.tx.paymentIntent.findUnique).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
  });

  it('ignores a claimed refund without an authoritative provider record', async () => {
    const mock = new MockPaymentProvider(0, new MockPaymentProviderFixtureStore());
    await mock.authorize({
      ...operatorAttempt,
      ...originalTerms,
      organizationId,
      idempotencyKey: key,
    });
    await mock.capture({ ...operatorAttempt, ...originalTerms, idempotencyKey: key });
    const f = recovery('REFUND', originalTerms);
    const worker = delivery(f, 'REFUND', mock);
    await expect(
      worker.deliver({ ...worker.notice, outcome: 'REFUNDED', authoritative: true }),
    ).resolves.toBe('noop');
    expect(worker.ownership.finish).not.toHaveBeenCalled();
    expect(worker.tasks.retryLater).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.credit).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
    expect(f.tx.paymentIntent.update).not.toHaveBeenCalled();
    expect(f.ledger.enqueue).not.toHaveBeenCalled();
  });
});
