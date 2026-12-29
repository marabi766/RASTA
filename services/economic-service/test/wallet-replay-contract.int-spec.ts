import { Test } from '@nestjs/testing';
import { runWithContext, type RequestContext } from '@rasta/nest-common';

import legacyDecline from '../../../packages/testing/fixtures/legacy-top-up-decline.json';
import type { IdempotencyKey } from '../src/generated/prisma';
import { LedgerRepository } from '../src/ledger/ledger.repository';
import { LedgerService } from '../src/ledger/ledger.service';
import { PaymentReconciliationRepository } from '../src/payment/payment-reconciliation.repository';
import { PaymentService } from '../src/payment/payment.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { hashRequestBody, IdempotencyStore } from '../src/shared/idempotency';
import { ENV, LOGGER, PAYMENT_PROVIDER } from '../src/tokens';
import { WalletController } from '../src/wallet/wallet.controller';
import { WalletRepository } from '../src/wallet/wallet.repository';
import { WalletService } from '../src/wallet/wallet.service';
import { PLATFORM_ORGANIZATION_ID, silentLogger } from './helpers';

const organizationId = 'ORG-DEH-0001';
const walletId = 'WLT_00000000000000000000000001';
const key = 'legacy-decline-replay';
const authorization = 'Bearer synthetic-replay-credential';
// Named failure from the closed set of mock-provider directives. Keep the
// legacy wire shape, but do not turn an unexplained decline into evidence.
const providerDecline = { ...legacyDecline, failureReason: 'PROVIDER_DECLINED' };
const instrument = 'fail:PROVIDER_DECLINED';
// Fixed wire vector independently checked with the portal's signedTopUp fixture.
const signedDecline = {
  ...providerDecline,
  receiptProof: '35113cdaaa43a40f13fce0db6eea5411af71fb648c0935d751995376b8be385c',
};
const context: RequestContext = {
  organizationId,
  organizationIds: [organizationId],
  roles: ['ORGANIZATION_ADMIN'],
  userId: 'USR-test',
  issuer: 'https://test.invalid',
  subject: 'test-owner',
  authType: 'USER',
  requestId: 'request-test',
  correlationId: 'correlation-test',
  startedAt: 0,
};

const scope = { organizationId, endpoint: 'POST /v1/wallets/:id/top-up', key };
const body = { amountMinor: '50000', instrument };
type Age = 'active' | 'expired';

// Let the real store encounter a unique conflict,
// evict an expired key, then read back the response it actually persisted.
function keyTable(age: Age) {
  type Row = Omit<IdempotencyKey, 'createdAt'>;
  const original: Row = {
    ...scope,
    state: 'COMPLETED',
    requestHash: hashRequestBody({ id: walletId, body }),
    canonicalHash: null,
    actorHash: hashRequestBody({
      authType: context.authType,
      issuer: context.issuer,
      subject: context.subject,
    }),
    claimToken: null,
    responseStatus: 201,
    responseBody: providerDecline,
    expiresAt: age === 'expired' ? new Date(0) : new Date('2099-01-01T00:00:00Z'),
  };
  let row: Row | null = original;
  const idempotencyKey = {
    create: jest.fn(async ({ data }: { data: Omit<Row, 'responseStatus' | 'responseBody'> }) => {
      if (row) throw Object.assign(new Error('duplicate key'), { code: 'P2002' });
      row = { ...data, responseStatus: null, responseBody: null };
    }),
    findUnique: jest.fn(async () => row),
    deleteMany: jest.fn(async () => {
      row = null;
      return { count: 1 };
    }),
    updateMany: jest.fn(async ({ data }: { data: Partial<Row> }) => {
      if (!row) return { count: 0 };
      row = { ...row, ...data };
      return { count: 1 };
    }),
  };
  return { original, idempotencyKey, current: () => row };
}

async function setup(age: Age) {
  const wallet = {
    id: walletId,
    organizationId,
    status: 'ACTIVE',
    currency: 'IRR',
    ledgerAccountId: 'test-ledger',
  };
  const getById = jest.fn().mockResolvedValue(wallet);
  const intent = {
    createdByIssuer: context.issuer,
    createdBySubject: context.subject,
    id: 'PAY_00000000000000000000000004',
    organizationId,
    walletId,
    idempotencyKey: key,
    requestHash: hashRequestBody({
      walletId,
      amountMinor: '50000',
      currency: 'IRR',
      instrument,
    }),
    status: 'FAILED',
    amountMinor: 50000n,
    currency: 'IRR',
    provider: 'mock',
    simulated: true,
    transactionId: null,
    providerReference: null as string | null,
    refundedAt: null,
    failureReason: providerDecline.failureReason,
  };
  const table = keyTable(age);
  const claims = {
    idempotencyKey: table.idempotencyKey,
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const tx = {
    idempotencyKey: table.idempotencyKey,
    paymentIntent: {
      findUnique: jest.fn().mockResolvedValue(intent),
      findUniqueOrThrow: jest.fn().mockResolvedValue(intent),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ status: intent.status }]),
    transaction: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const lock = jest.fn().mockResolvedValue([wallet]);
  const credit = jest.fn();
  const provider = {
    name: 'mock',
    simulated: true,
    authorize: jest.fn(),
    capture: jest.fn(),
    refund: jest.fn(),
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [WalletController],
    providers: [
      PaymentService,
      IdempotencyStore,
      {
        provide: PrismaService,
        useValue: {
          client: {
            ...tx,
            $transaction: <T>(work: (client: typeof claims) => Promise<T>): Promise<T> =>
              work(claims),
          },
          transaction: <T>(work: (client: typeof tx) => Promise<T>): Promise<T> => work(tx),
        },
      },
      { provide: WalletService, useValue: { getById, credit } },
      { provide: WalletRepository, useValue: { lock } },
      { provide: PAYMENT_PROVIDER, useValue: provider },
      {
        provide: ENV,
        useValue: {
          ECONOMIC_IDEMPOTENCY_TTL_HOURS: 24,
          ECONOMIC_PLATFORM_ORGANIZATION_ID: PLATFORM_ORGANIZATION_ID,
        },
      },
      { provide: LOGGER, useValue: silentLogger },
      // Replays resolve the platform's clearing account even for a declined
      // payment. Exercise the real owner mapping without posting a journal.
      LedgerRepository,
      LedgerService,
      { provide: PaymentReconciliationRepository, useValue: {} },
    ],
  }).compile();

  const controller = moduleRef.get(WalletController);
  const submit = (
    actor = context,
    request: { amountMinor: string; instrument?: string } = body,
  ): Promise<unknown> =>
    runWithContext(actor, () => controller.topUp(walletId, key, request, authorization));
  return { moduleRef, submit, provider, wallet, intent, tx, lock, credit, ...table };
}

// The web session test consumes the same legacy wire receipt.
describe.each(['active', 'expired'] as const)('%s top-up key', (age) => {
  let fixture: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    fixture = await setup(age);
  });
  afterEach(async () => {
    const { moduleRef, provider, credit, tx } = fixture;
    await moduleRef.close();
    expect(provider.authorize).not.toHaveBeenCalled();
    expect(provider.capture).not.toHaveBeenCalled();
    expect(provider.refund).not.toHaveBeenCalled();
    expect(credit).not.toHaveBeenCalled();
    expect(tx.paymentIntent.create).not.toHaveBeenCalled();
    expect(tx.paymentIntent.update).not.toHaveBeenCalled();
    expect(tx.paymentIntent.updateMany).not.toHaveBeenCalled();
  });

  it('returns the exact decline twice with no new payment or credit', async () => {
    const { submit, tx, intent, lock, idempotencyKey, original, current } = fixture;
    await expect(submit()).resolves.toStrictEqual(signedDecline);
    await expect(submit()).resolves.toStrictEqual(signedDecline);
    expect(idempotencyKey.findUnique).toHaveBeenCalledWith({
      where: { organizationId_endpoint_key: scope },
    });
    expect(tx.paymentIntent.findUnique).toHaveBeenCalledTimes(2);
    expect(tx.paymentIntent.findUnique).toHaveBeenCalledWith({
      where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: key } },
    });
    expect(tx.transaction.findFirst).toHaveBeenCalledTimes(2);
    expect(tx.transaction.findFirst).toHaveBeenCalledWith({
      where: { organizationId, sourceType: 'PAYMENT_INTENT', sourceReference: intent.id },
      select: { id: true },
    });
    if (age === 'active') {
      expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
      expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(current()).toBe(original);
      return;
    }
    expect(tx.$queryRaw).toHaveBeenCalledWith(expect.anything(), intent.id, organizationId);
    expect(tx.paymentIntent.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: intent.id, organizationId },
    });
    expect(lock).toHaveBeenCalledWith(tx, [walletId], organizationId);
    expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
    expect(idempotencyKey.deleteMany).toHaveBeenCalledWith({
      where: { ...scope, expiresAt: { lte: expect.any(Date) } },
    });
    expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(idempotencyKey.updateMany).toHaveBeenCalledWith({
      where: {
        ...scope,
        claimToken: idempotencyKey.create.mock.calls[1]?.[0].data.claimToken,
        state: 'IN_PROGRESS',
      },
      data: expect.objectContaining({
        state: 'COMPLETED',
        responseStatus: 201,
        responseBody: providerDecline,
        claimToken: expect.stringContaining(':receipt-v1:'),
      }),
    });
  });

  if (age === 'active') {
    it('refuses another actor before reading the intent for a bound key', async () => {
      await expect(fixture.submit({ ...context, subject: 'other-owner' })).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      expect(fixture.tx.paymentIntent.findUnique).not.toHaveBeenCalled();
      expect(fixture.current()).toBe(fixture.original);
    });

    it('withholds a stored receipt with a different amount', async () => {
      fixture.original.responseBody = { ...providerDecline, amountMinor: '50001' };
      await expect(fixture.submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(fixture.idempotencyKey.updateMany).not.toHaveBeenCalled();
    });
  } else {
    it('rechecks the creator under lock before replacing the expired response', async () => {
      const { intent, tx, submit, idempotencyKey } = fixture;
      tx.paymentIntent.findUniqueOrThrow.mockResolvedValue({
        ...intent,
        createdBySubject: 'other-owner',
      });
      await expect(submit()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(idempotencyKey.deleteMany).toHaveBeenLastCalledWith({
        where: {
          ...scope,
          state: 'IN_PROGRESS',
          claimToken: idempotencyKey.create.mock.calls[1]?.[0].data.claimToken,
        },
      });
    });

    it('verifies the recovered receipt even if the altered intent and body agree', async () => {
      await expect(fixture.submit()).resolves.toStrictEqual(signedDecline);
      const saved = fixture.current();
      if (!saved) throw new Error('Missing recovered response');
      fixture.intent.failureReason = 'CAPTURE_DECLINED';
      saved.responseBody = { ...providerDecline, failureReason: fixture.intent.failureReason };
      await expect(fixture.submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(fixture.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    });
  }

  it('refuses an auditor before looking up any key', async () => {
    await expect(fixture.submit({ ...context, roles: ['AUDITOR'] })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(fixture.idempotencyKey.create).not.toHaveBeenCalled();
    expect(fixture.tx.paymentIntent.findUnique).not.toHaveBeenCalled();
  });

  it('checks wallet ownership before probing the key', async () => {
    fixture.wallet.organizationId = 'ORG-OTHER';
    await expect(fixture.submit()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(fixture.idempotencyKey.create).not.toHaveBeenCalled();
    expect(fixture.tx.paymentIntent.findUnique).not.toHaveBeenCalled();
  });

  it('refuses another amount under the same key', async () => {
    await expect(fixture.submit(context, { ...body, amountMinor: '50001' })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(fixture.idempotencyKey.updateMany).not.toHaveBeenCalled();
  });

  it.each([{ issuer: 'https://other.invalid' }, { subject: 'other-owner' }])(
    'checks the intent creator even without a key actor %j',
    async (change) => {
      fixture.original.actorHash = null;
      await expect(fixture.submit({ ...context, ...change })).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      expect(fixture.tx.paymentIntent.findUnique).toHaveBeenCalledTimes(1);
      expect(fixture.idempotencyKey.updateMany).not.toHaveBeenCalled();
    },
  );

  it.each([{ name: 'other' }, { simulated: false }])(
    'refuses provider drift %j even when intent and receipt agree',
    async (change) => {
      Object.assign(fixture.provider, change);
      await expect(fixture.submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(fixture.idempotencyKey.updateMany).not.toHaveBeenCalled();
    },
  );

  it('rejects a decline contradicted by a transaction naming the intent', async () => {
    fixture.tx.transaction.findFirst.mockResolvedValue({ id: 'TXN_00000000000000000000000002' });
    await expect(fixture.submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(fixture.idempotencyKey.updateMany).not.toHaveBeenCalled();
  });

  it('never discloses an uncertain marker as a terminal decline', async () => {
    fixture.intent.failureReason = 'CAPTURED_REFUND_UNKNOWN';
    fixture.original.responseBody = {
      ...providerDecline,
      failureReason: fixture.intent.failureReason,
    };
    await expect(fixture.submit()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(fixture.idempotencyKey.updateMany).not.toHaveBeenCalled();
  });

  it('withholds a legacy decline when the original instrument gave no decline evidence', async () => {
    const { intent, submit, original, idempotencyKey } = fixture;
    const request = { amountMinor: body.amountMinor };
    original.requestHash = hashRequestBody({ id: walletId, body: request });
    original.responseBody = legacyDecline;
    intent.requestHash = hashRequestBody({
      walletId,
      ...request,
      currency: 'IRR',
      instrument: null,
    });
    intent.failureReason = legacyDecline.failureReason;
    await expect(submit(context, request)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
  });

  it('retains the unresolved intent across retries without answering a decline', async () => {
    const { intent, submit, idempotencyKey, original, current } = fixture;
    // An authorized attempt owns a reference and could not have carried an
    // authorization-refusal directive. The remaining uncertainty is the refund.
    const request = { amountMinor: body.amountMinor };
    original.requestHash = hashRequestBody({ id: walletId, body: request });
    intent.requestHash = hashRequestBody({
      walletId,
      ...request,
      currency: 'IRR',
      instrument: null,
    });
    intent.status = 'AUTHORIZED';
    intent.providerReference = 'mock_' + intent.id;
    intent.failureReason = 'CAPTURED_REFUND_UNKNOWN';
    const code = age === 'active' ? 'INTERNAL_ERROR' : 'BUSINESS_RULE_VIOLATION';
    await expect(submit(context, request)).rejects.toMatchObject({ code });
    await expect(submit(context, request)).rejects.toMatchObject({ code });
    expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(current()).toBe(age === 'active' ? original : null);
    expect(intent).toMatchObject({
      status: 'AUTHORIZED',
      failureReason: 'CAPTURED_REFUND_UNKNOWN',
      transactionId: null,
    });
  });
});
