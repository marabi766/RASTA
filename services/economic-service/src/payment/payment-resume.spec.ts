import type * as Ulid from 'ulid';
import responses from '../../../../packages/testing/fixtures/wallet-top-up-responses.json';
import { platformId, refundJournal, topUpJournal } from '../../test/payment-journal.fixture';
import { ECONOMIC_EVENTS } from '../events/events';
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
import { PaymentController } from './payment.controller';
import { CAPTURED_NOT_CREDITED, REFUNDED_NOT_REVERSED, PaymentService } from './payment.service';
import { MockPaymentProvider } from './mock.provider';
import type { PaymentProvider } from './provider';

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

// Only the intent survives between requests. A purged claim accepts the insert
// immediately. An expired one collides first, then the real store reclaims it.
function retry(
  claim: 'expired' | 'purged',
  status: (typeof states)[number],
  journalId = 'sample-journal',
) {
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
    providerReference: 'mock_sample-intent',
    simulated: true,
    requestHash: topUpRequestHash(walletId, 2500n, 'IRR'),
    status,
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
    currency: 'IRR',
    ...balances,
  };
  const tx = {
    idempotencyKey,
    $queryRaw: jest.fn(async () => [{ status: intent.status }]),
    wallet: { findUnique: jest.fn().mockResolvedValue(wallet) },
    walletHold: { findUnique: jest.fn(), findFirst: jest.fn() },
    paymentRefundDecline: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    paymentIntent: {
      findUnique: jest.fn(async () => ({ ...intent })),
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
      findMany: jest
        .fn()
        .mockImplementation(async () =>
          intent.transactionId
            ? [
                topUpJournal(
                  organizationId,
                  wallet.ledgerAccountId,
                  intent.transactionId,
                  journalId,
                ),
              ]
            : [],
        ),
    },
  };
  const transaction = (work: (client: typeof tx) => Promise<unknown>): Promise<unknown> => work(tx);
  const prisma = {
    client: { ...tx, $transaction: transaction },
    transaction,
  } as unknown as PrismaService;
  const env = {
    ECONOMIC_IDEMPOTENCY_TTL_HOURS: 24,
    ECONOMIC_PLATFORM_ORGANIZATION_ID: platformId,
  } as EconomicEnv;
  const repository = new WalletRepository(prisma);
  const ledger = { enqueue: jest.fn(), reverse: jest.fn() };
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
  const request = (actor = creator, amountMinor = '2500', authorization = 'Bearer test-first') =>
    runWithContext(actor, async () =>
      controller.topUp(walletId, key, { amountMinor }, authorization),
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
    request,
    refused,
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
    reconciliation,
    store,
  };
}

describe.each(['expired', 'purged'] as const)('%s top-up claim', (claim) => {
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
      f.intent.requestHash = topUpRequestHash(walletId, 10n, 'IRR');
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

  it.each([null, '', 'UNKNOWN', CAPTURED_NOT_CREDITED, 'REFUND_UNKNOWN', 'private text'])(
    'refuses a nonterminal or invalid reason under lock %#',
    async (failureReason) => {
      const f = retry(claim, 'FAILED');
      f.tx.paymentIntent.findUniqueOrThrow.mockResolvedValue({ ...f.intent, failureReason });
      await rejected(f);
    },
  );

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
    const actor = { ...creator, ...fields };
    await expect(f.request(actor)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(f.tx.idempotencyKey.create).not.toHaveBeenCalled();
    await expect(
      runWithContext(actor, () =>
        f.payments.topUp(walletId, { amountMinor: '2500', idempotencyKey: key }),
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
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

// Same unsigned test credentials as the web adapter. Authentication is supplied
// separately by the request context, never by decoding these fixture strings.
function bearer(extra: Record<string, string> = {}): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    org_id: organizationId,
    org_ids: [organizationId],
    org_roles: [`${organizationId}:ORGANIZATION_ADMIN`],
    ...extra,
  };
  return `Bearer ${encode({ alg: 'none' })}.${encode(claims)}.signature`;
}

it.each(responses)(
  'emits the exact web $receipt.status response and rebinds it on replay',
  async ({ receipt, proof, refreshedProof }) => {
    const capture = receipt.status === 'CAPTURED';
    const f = retry('purged', capture ? 'AUTHORIZED' : 'FAILED', 'JRN_00000000000000000000000003');
    f.intent.id = 'PAY_00000000000000000000000001';
    const row = retainClaim(f.tx.idempotencyKey);
    const ids = jest.requireActual<typeof Ulid>('ulid');
    const transactionId = jest.spyOn(ids, 'ulid').mockReturnValueOnce('00000000000000000000000002');
    try {
      await expect(f.request(creator, '2500', bearer())).resolves.toStrictEqual({
        ...receipt,
        receiptProof: proof,
      });
      await expect(f.request(creator, '2500', bearer({ jti: 'refresh' }))).resolves.toStrictEqual({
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
  await expect(f.request(creator, '2500', '')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  expect(f.tx.idempotencyKey.create).not.toHaveBeenCalled();
  expect(f.credit).not.toHaveBeenCalled();
});

it('rechecks a genuine decline on every active replay without replacing the receipt', async () => {
  const f = retry('purged', 'FAILED');
  const keys = f.tx.idempotencyKey;
  retainClaim(keys);
  const first = await f.request();
  expect(first).toStrictEqual({
    receiptProof: expect.any(String),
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

const source = topUpJournal(
  organizationId,
  'sample-account',
  'sample-transaction',
  'sample-journal',
);
function refundRetry(outcome: 'REFUNDED' | 'FAILED') {
  const f = retry('purged', 'CAPTURED');
  const controller = new PaymentController(f.payments, f.store);
  const keys = f.tx.idempotencyKey;
  const row = retainClaim(keys);
  const before = { ...balances, ledgerBalanceMinor: 2510n, availableBalanceMinor: 2510n };
  const after = { ...balances, ledgerBalanceMinor: 10n, availableBalanceMinor: 10n };
  Object.assign(f.wallet, before);
  const hold = {
    id: 'sample-hold',
    currency: f.wallet.currency,
    amountMinor: f.intent.amountMinor,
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
  f.provider.refund.mockResolvedValue({
    outcome,
    paymentIntentId: f.intent.id,
    amountMinor: f.intent.amountMinor,
    currency: f.intent.currency,
    idempotencyKey: key + ':refund',
    providerReference: f.intent.providerReference,
    simulated: true,
  });
  const reversal = refundJournal(
    source,
    'sample-reversal',
    'Refund of payment sample-intent: sample refund',
  );
  f.ledger.reverse.mockResolvedValue(reversal);
  f.tx.journal.findMany.mockImplementation(async () =>
    f.ledger.reverse.mock.calls.length
      ? [{ ...source, reversedBy: { id: reversal.id } }, reversal]
      : [source],
  );
  const request = (actor = creator, reason = 'sample refund') =>
    runWithContext({ ...actor, roles: ['SYSTEM_ADMIN'] }, () =>
      controller.refund(f.intent.id, 'sample-refund-key', { reason }),
    );
  const once = (): void => {
    expect(place).toHaveBeenCalledTimes(1);
    expect(f.provider.refund).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(f.ledger.enqueue).toHaveBeenCalledTimes(1);
    expect(f.ledger.reverse).toHaveBeenCalledTimes(outcome === 'REFUNDED' ? 1 : 0);
  };
  return { ...f, request, once, keys, row, place, release };
}

function strandedCapture(reply: unknown) {
  const f = retry('purged', 'AUTHORIZED');
  f.intent.failureReason = null;
  f.provider.refund.mockResolvedValue(reply);
  jest.spyOn(f.payments['logger'], 'error').mockImplementation(() => undefined);
  const cause = new Error('credit unavailable');
  const compensate = () =>
    f.payments['returnUncreditedCapture'](
      {
        ...f.intent,
        intentId: f.intent.id,
        recovering: false,
        ledgerAccountId: f.wallet.ledgerAccountId,
      },
      f.intent.providerReference,
      key,
      cause,
      undefined,
    );
  return { ...f, compensate, cause };
}

describe('immediate refund evidence', () => {
  const identity = (suffix: 'refund' | 'uncredited') => ({
    paymentIntentId: 'sample-intent',
    idempotencyKey: key + ':' + suffix,
    amountMinor: 2500n,
    currency: 'IRR',
  });
  const declined = {
    outcome: 'FAILED',
    providerReference: 'mock_sample-intent',
    failureCode: 'NOT_PERMITTED',
    simulated: true,
  };
  const refunded = {
    outcome: 'REFUNDED',
    providerReference: 'mock_sample-intent',
    simulated: true,
  };
  it.each([
    null,
    ...[declined, refunded].flatMap((reply) => [
      { ...reply, amountMinor: undefined, currency: undefined },
      { ...reply, amountMinor: 2501n },
      { ...reply, currency: 'USD' },
    ]),
    { ...declined, paymentIntentId: undefined },
    { ...declined, idempotencyKey: 'other' },
    { ...declined, simulated: undefined },
    { ...refunded, idempotencyKey: undefined },
    { ...refunded, paymentIntentId: 'other' },
    { ...refunded, simulated: undefined },
    { ...declined, failureCode: 'ALREADY_REFUNDED' },
    { ...declined, failureCode: 'PROVIDER_UNAVAILABLE' },
    { ...declined, failureCode: 'ISSUER_TIMEOUT' },
    { ...declined, failureCode: 'private text' },
    { ...declined, failureCode: 1 },
    { ...declined, outcome: 'UNKNOWN' },
    { ...declined, authoritative: false },
    { ...declined, providerReference: 'another-reference' },
    { ...declined, simulated: false },
    { ...refunded, simulated: 'true' },
    { ...refunded, failureCode: 'NOT_PERMITTED' },
    { ...refunded, providerReference: '' },
    { ...refunded, providerReference: 'another-reference' },
    { ...refunded, simulated: false },
  ])('keeps the hold and blocks uncredited recovery for an invalid reply %#', async (reply) => {
    const f = refundRetry('FAILED');
    f.provider.refund.mockResolvedValueOnce(reply && { ...identity('refund'), ...reply });
    await expect(f.request()).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
    expect(f.intent.failureReason).toBe('REFUND_UNKNOWN');
    expect(f.place).toHaveBeenCalledTimes(1);
    expect(f.release).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
    expect(f.keys.updateMany).not.toHaveBeenCalled();
    expect(f.reconciliation.recordOutcome).not.toHaveBeenCalled();
    expect(f.reconciliation.open).toHaveBeenLastCalledWith(
      f.tx,
      expect.objectContaining({
        kind: 'REFUND',
        outcome: 'PROVIDER_OUTCOME_UNKNOWN',
      }),
    );

    const g = strandedCapture(reply && { ...identity('uncredited'), ...reply });
    await expect(g.compensate()).rejects.toBe(g.cause);
    expect(g.intent.failureReason).toBe('CAPTURED_REFUND_UNKNOWN');
    expect(g.reconciliation.recordOutcome).not.toHaveBeenCalled();
    expect(g.reconciliation.open).toHaveBeenCalledWith(
      g.tx,
      expect.objectContaining({
        kind: 'UNCREDITED_REFUND',
        outcome: 'PROVIDER_OUTCOME_UNKNOWN',
      }),
    );
    await expect(g.request()).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
    expect(g.credit).not.toHaveBeenCalled();
    expect(g.provider.refund).toHaveBeenCalledTimes(1);
  });

  it('keeps the hold when the provider switches money mode during the call', async () => {
    const f = refundRetry('REFUNDED');
    f.provider.refund.mockImplementationOnce(async () => {
      f.provider.simulated = false;
      return { ...identity('refund'), ...refunded, simulated: false };
    });
    await expect(f.request()).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
    expect(f.intent.failureReason).toBe('REFUND_UNKNOWN');
    expect(f.reconciliation.recordOutcome).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
  });

  it('accepts genuine mock refunds only for the requested path', async () => {
    const f = refundRetry('REFUNDED');
    const provider = new MockPaymentProvider();
    const capture = {
      ...identity('refund'),
      providerReference: 'mock_sample-intent',
      idempotencyKey: key,
    };
    await provider.authorize({ ...capture, organizationId });
    await provider.capture(capture);
    f.provider.refund.mockImplementation(provider.refund.bind(provider));
    await expect(f.request()).resolves.toMatchObject({
      reversalJournalId: 'sample-reversal',
      simulated: true,
    });
    f.once();
    expect(f.provider.refund).toHaveBeenCalledWith(expect.objectContaining(identity('refund')));

    const g = strandedCapture(null);
    const other = new MockPaymentProvider();
    await other.authorize({ ...capture, organizationId });
    await other.capture(capture);
    g.provider.refund.mockImplementation(other.refund.bind(other));
    await expect(g.compensate()).resolves.toMatchObject({
      status: 'FAILED',
      failureReason: 'CAPTURE_NOT_CREDITED',
    });
    expect(g.provider.refund).toHaveBeenCalledWith(expect.objectContaining(identity('uncredited')));
    expect(g.credit).not.toHaveBeenCalled();
    expect(g.reconciliation.open).not.toHaveBeenCalled();
  });

  it('does not send a refund without a capture reference', async () => {
    const f = refundRetry('REFUNDED');
    f.intent.providerReference = '';
    await expect(f.request()).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
    expect(f.intent.failureReason).toBe('REFUND_UNKNOWN');
    expect(f.provider.refund).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    expect(f.ledger.reverse).not.toHaveBeenCalled();
  });

  it('credits once on same-key recovery after a confirmed refusal', async () => {
    const f = strandedCapture({ ...identity('uncredited'), ...declined });
    await expect(f.compensate()).rejects.toBe(f.cause);
    expect(f.intent.failureReason).toBe(CAPTURED_NOT_CREDITED);
    expect(f.reconciliation.recordOutcome).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({
        outcome: 'DECLINED',
        attemptKey: key + ':uncredited',
        providerReference: f.intent.providerReference,
      }),
    );
    await expect(f.request()).resolves.toMatchObject({ status: 'CAPTURED' });
    await expect(f.request()).resolves.toMatchObject({ status: 'CAPTURED' });
    expect(f.credit).toHaveBeenCalledTimes(1);
    expect(f.provider.refund).toHaveBeenCalledTimes(1);
  });
});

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
  lookup.mockResolvedValue({ id: 'sample-hold', currency: f.wallet.currency, amountMinor: 1n });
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
