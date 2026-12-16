import { RastaError, createSystemContext, runWithContext } from '@rasta/nest-common';
import type { EconomicEnv } from '../config/env';
import type { LedgerService } from '../ledger/ledger.service';
import type { PrismaService } from '../prisma/prisma.service';
import { IdempotencyStore } from '../shared/idempotency';
import { WalletController } from '../wallet/wallet.controller';
import { WalletRepository } from '../wallet/wallet.repository';
import { WalletService } from '../wallet/wallet.service';
import type { PaymentReconciliationRepository } from './payment-reconciliation.repository';
import { PaymentController } from './payment.controller';
import { PaymentService } from './payment.service';
import type { PaymentProvider } from './provider';

const organizationId = 'org-caller';
const foreign = { organizationId: 'org-other' };
const key = 'sample-payment-key';
const routes = ['topUp', 'refund'] as const;
const keyStates = ['fresh', 'conflicting', 'retained'] as const;

// Keep the actual ownership checks and the store's execution/replay dispatch.
// Only the target rows and the outcome of claiming the key are scripted.
function fixture(route: (typeof routes)[number], state: (typeof keyStates)[number]) {
  const wallet = { findUnique: jest.fn() };
  const paymentIntent = { findUnique: jest.fn() };
  const prisma = { client: { wallet, paymentIntent } } as unknown as PrismaService;
  const ledger = {} as LedgerService;
  const env = {} as EconomicEnv;
  const repository = new WalletRepository(prisma);
  const wallets = new WalletService(repository, ledger, prisma);
  const payments = new PaymentService(
    prisma,
    ledger,
    wallets,
    repository,
    {} as PaymentProvider,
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
    organizationId,
    organizationIds: [organizationId],
  });
  const id = route === 'topUp' ? 'wallet-sample' : 'intent-sample';
  const read = route === 'topUp' ? wallet.findUnique : paymentIntent.findUnique;
  const request = (): Promise<unknown> =>
    runWithContext(context, async () => {
      if (route === 'topUp') {
        return new WalletController(wallets, payments, store).topUp(id, key, {
          amountMinor: '2500',
        });
      }
      return new PaymentController(payments, store).refund(id, key, { reason: 'sample refund' });
    });
  return { request, read, id, run, claim, release };
}

describe.each(routes)('%s ownership before idempotency', (route) => {
  describe.each(keyStates)('%s key', (state) => {
    it.each([
      { target: 'foreign', row: foreign },
      { target: 'missing', row: null },
    ])('conceals a $target target without accessing the store', async ({ row }) => {
      const { request, read, id, run, claim, release } = fixture(route, state);
      read.mockResolvedValue(row);

      await expect(request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(read).toHaveBeenCalledWith({ where: { id } });
      expect(run).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    });
  });

  it('still reports a conflicting key for an owned target', async () => {
    const { request, read, claim } = fixture(route, 'conflicting');
    read.mockResolvedValue({ organizationId });
    await expect(request()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it.each(['fresh', 'retained'] as const)('rechecks ownership after a %s claim', async (state) => {
    const { request, read, claim, release } = fixture(route, state);
    read.mockResolvedValueOnce({ organizationId }).mockResolvedValue(foreign);

    await expect(request()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledTimes(state === 'fresh' ? 1 : 0);
  });
});
