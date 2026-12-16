import { Test } from '@nestjs/testing';
import { runWithContext, type RequestContext } from '@rasta/nest-common';

import legacyDecline from '../../../packages/testing/fixtures/legacy-top-up-decline.json';
import { LedgerService } from '../src/ledger/ledger.service';
import { PaymentReconciliationRepository } from '../src/payment/payment-reconciliation.repository';
import { PaymentService } from '../src/payment/payment.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { hashRequestBody, IdempotencyStore } from '../src/shared/idempotency';
import { ENV, PAYMENT_PROVIDER } from '../src/tokens';
import { WalletController } from '../src/wallet/wallet.controller';
import { WalletRepository } from '../src/wallet/wallet.repository';
import { WalletService } from '../src/wallet/wallet.service';

const organizationId = 'ORG-DEH-0001';
const walletId = 'WLT_00000000000000000000000001';
const key = 'legacy-decline-replay';
const context: RequestContext = {
  organizationId,
  organizationIds: [organizationId],
  roles: ['ORGANIZATION_ADMIN'],
  userId: 'USR-test',
  authType: 'USER',
  requestId: 'request-test',
  correlationId: 'correlation-test',
  startedAt: 0,
};

// The web session test consumes this same wire receipt. Exercise both recovery
// from the intent after key expiry and replay of the completed response.
it('replays a legacy mock decline only to the wallet owner without a new payment', async () => {
  const getById = jest
    .fn()
    .mockResolvedValue({ organizationId, status: 'ACTIVE', currency: 'IRR' });
  const findUnique = jest.fn().mockResolvedValue({
    id: 'PAY_00000000000000000000000004',
    organizationId,
    walletId,
    idempotencyKey: key,
    requestHash: hashRequestBody({
      walletId,
      amountMinor: '50000',
      currency: 'IRR',
      instrument: null,
    }),
    status: 'FAILED',
    amountMinor: 50000n,
    currency: 'IRR',
    provider: 'mock',
    simulated: true,
    transactionId: null,
    failureReason: 'DECLINED',
  });
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const tx = { idempotencyKey: { updateMany } };
  const moduleRef = await Test.createTestingModule({
    controllers: [WalletController],
    providers: [
      PaymentService,
      IdempotencyStore,
      {
        provide: PrismaService,
        useValue: {
          client: { paymentIntent: { findUnique } },
          transaction: (work: (client: typeof tx) => Promise<void>): Promise<void> => work(tx),
        },
      },
      { provide: WalletService, useValue: { getById } },
      // Any attempt to charge, credit or reconcile would fail this replay.
      ...[
        WalletRepository,
        LedgerService,
        PaymentReconciliationRepository,
        ENV,
        PAYMENT_PROVIDER,
      ].map((provide) => ({ provide, useValue: {} })),
    ],
  }).compile();

  try {
    const claim = jest.spyOn(moduleRef.get(IdempotencyStore), 'claim');
    const controller = moduleRef.get(WalletController);
    const submit = (): Promise<unknown> =>
      runWithContext(context, () => controller.topUp(walletId, key, { amountMinor: '50000' }));

    claim.mockResolvedValueOnce({ kind: 'PROCEED', token: 'test-claim' });
    const first = await submit();
    expect(first).toStrictEqual(legacyDecline);
    expect(findUnique).toHaveBeenCalledWith({
      where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: key } },
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        organizationId,
        endpoint: 'POST /v1/wallets/:id/top-up',
        key,
        claimToken: 'test-claim',
        state: 'IN_PROGRESS',
      },
      data: { state: 'COMPLETED', responseStatus: 201, responseBody: legacyDecline },
    });

    claim.mockResolvedValue({ kind: 'REPLAY', status: 201, body: first });
    await expect(submit()).resolves.toStrictEqual(legacyDecline);
    getById.mockResolvedValueOnce({ organizationId: 'ORG-OTHER' });
    await expect(submit()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(findUnique).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledTimes(1);
  } finally {
    await moduleRef.close();
  }
});
