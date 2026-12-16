import { createSystemContext, RastaError, runWithContext } from '@rasta/nest-common';
import type { EconomicEnv } from '../config/env';
import type { LedgerService } from '../ledger/ledger.service';
import type { PrismaService } from '../prisma/prisma.service';
import { IdempotencyStore } from '../shared/idempotency';
import { WalletController } from '../wallet/wallet.controller';
import { WalletRepository } from '../wallet/wallet.repository';
import { WalletService } from '../wallet/wallet.service';
import type { PaymentReconciliationRepository } from './payment-reconciliation.repository';
import { topUpRequestHash } from './payment-replay';
import { CAPTURED_NOT_CREDITED, PaymentService } from './payment.service';
import type { PaymentProvider } from './provider';

const organizationId = 'sample-org';
const walletId = 'sample-wallet';
const key = 'sample-top-up-key';
const creator = createSystemContext({
  correlationId: 'sample-retry',
  authType: 'USER',
  roles: ['ORGANIZATION_ADMIN'],
  organizationId,
  organizationIds: [organizationId],
  userId: 'sample-user',
  issuer: 'https://issuer.example',
  subject: 'sample-creator',
});
const balances = {
  ledgerBalanceMinor: 2500n,
  pendingBalanceMinor: 0n,
  availableBalanceMinor: 2500n,
};
const states = ['FAILED', 'CAPTURED', 'AUTHORIZED', 'CREATED', 'REFUNDED'] as const;

// Only the intent survives between requests. A purged claim accepts the insert
// immediately. An expired one collides first, then the real store reclaims it.
function retry(claim: 'expired' | 'purged', status: (typeof states)[number]) {
  const intent = {
    id: 'sample-intent',
    organizationId,
    walletId,
    idempotencyKey: key,
    createdBy: creator.userId,
    createdByIssuer: creator.issuer ?? null,
    createdBySubject: creator.subject ?? null,
    amountMinor: 2500n,
    currency: 'IRR',
    provider: 'mock',
    simulated: true,
    requestHash: topUpRequestHash(walletId, 2500n, 'IRR'),
    status,
    transactionId: status === 'CAPTURED' ? 'sample-transaction' : null,
    failureReason: status === 'AUTHORIZED' ? CAPTURED_NOT_CREDITED : null,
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
    currency: 'IRR',
    ...balances,
  };
  const tx = {
    idempotencyKey,
    $queryRaw: jest.fn(async () => [{ status: intent.status }]),
    wallet: { findUnique: jest.fn().mockResolvedValue(wallet) },
    paymentIntent: {
      findUnique: jest.fn(async () => ({ ...intent })),
      update: jest.fn(async ({ data }: { data: Partial<typeof intent> }) =>
        Object.assign(intent, data),
      ),
    },
    transaction: {
      create: jest.fn(),
      findFirst: jest.fn(async () => ({ id: intent.transactionId })),
    },
    journal: {
      findFirst: jest.fn().mockResolvedValue({ id: 'sample-journal' }),
      findFirstOrThrow: jest.fn().mockResolvedValue({ id: 'sample-journal' }),
    },
  };
  const transaction = (work: (client: typeof tx) => Promise<unknown>): Promise<unknown> => work(tx);
  const prisma = {
    client: { ...tx, $transaction: transaction },
    transaction,
  } as unknown as PrismaService;
  const env = { ECONOMIC_IDEMPOTENCY_TTL_HOURS: 24 } as EconomicEnv;
  const repository = new WalletRepository(prisma);
  const ledger = { enqueue: jest.fn() };
  const wallets = new WalletService(repository, ledger as unknown as LedgerService, prisma);
  const credit = jest
    .spyOn(wallets, 'credit')
    .mockResolvedValue({ journalId: 'sample-journal', balances });
  const lock = jest.spyOn(repository, 'lock').mockResolvedValue([wallet]);
  const provider = {
    name: 'mock',
    simulated: true,
    authorize: jest.fn(),
    capture: jest.fn(),
    refund: jest.fn(),
  };
  const payments = new PaymentService(
    prisma,
    ledger as unknown as LedgerService,
    wallets,
    repository,
    provider as unknown as PaymentProvider,
    {} as PaymentReconciliationRepository,
    env,
  );
  const controller = new WalletController(wallets, payments, new IdempotencyStore(prisma, env));
  const request = (actor = creator, amountMinor = '2500') =>
    runWithContext(actor, async () => controller.topUp(walletId, key, { amountMinor }));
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
    expect(tx.journal.findFirstOrThrow).not.toHaveBeenCalled();
    expect(lock).not.toHaveBeenCalled();
    expect(tx.paymentIntent.update).not.toHaveBeenCalled();
    expect(tx.transaction.create).not.toHaveBeenCalled();
    expect(credit).not.toHaveBeenCalled();
    expect(ledger.enqueue).not.toHaveBeenCalled();
    expect(provider.authorize).not.toHaveBeenCalled();
    expect(provider.capture).not.toHaveBeenCalled();
    expect(provider.refund).not.toHaveBeenCalled();
  };
  return { request, refused, intent, tx, credit, ledger, provider, wallet };
}

describe.each(['expired', 'purged'] as const)('%s top-up claim', (claim) => {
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
      expect(f.tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(f.credit).not.toHaveBeenCalled();
    },
  );

  it('lets only the creator finish a stranded capture once across further purges', async () => {
    const f = retry(claim, 'AUTHORIZED');
    await f.refused({ ...creator, issuer: 'https://other.example' });
    const result = await f.request();
    expect(result).toMatchObject({ status: 'CAPTURED', journalId: 'sample-journal' });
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
    await f.refused({ ...creator, ...fields });
  },
);

it('binds a captured top-up to its original balances across later wallet activity', async () => {
  const f = retry('purged', 'AUTHORIZED');
  const keys = f.tx.idempotencyKey;
  // Retain exactly what the real store inserts and completes in the credit transaction.
  const row: Record<string, unknown> = {};
  keys.create.mockImplementationOnce(({ data }: { data: object }) => Object.assign(row, data));
  keys.updateMany.mockImplementationOnce(({ data }: { data: object }) => {
    Object.assign(row, data);
    return { count: 1 };
  });
  const first = await f.request();
  expect(first).toMatchObject({ status: 'CAPTURED', balances: { ledgerBalanceMinor: '2500' } });
  keys.create.mockRejectedValue({ code: 'P2002' });
  keys.findUnique.mockResolvedValue(row);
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
        ...first,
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
