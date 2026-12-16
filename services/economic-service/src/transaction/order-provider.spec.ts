import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { SettlementService } from '../settlement/settlement.service';
import { createTransactionSchema } from './dto';
import { TransactionService } from './transaction.service';

it('refuses order writes before wallets, journal or state changes when simulation stops', async () => {
  const provider = { simulated: true };
  const transactionType = 'MARKETPLACE_ORDER';
  const organizationId = 'ORG-BUYER';
  const row = {
    organizationId,
    transactionType,
    status: 'HELD',
    counterpartyOrganizationId: 'ORG-SELLER',
  };
  const tx = { $executeRaw: jest.fn(), transaction: { updateMany: jest.fn() } };
  const prisma = {
    transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
  } as never;
  const repository = { lockForUpdate: async () => row } as never;
  const wallets = { getOrOpen: jest.fn() };
  const unused = {} as never;
  const service = new TransactionService(
    prisma,
    repository,
    wallets as never,
    unused,
    unused,
    unused,
    unused,
    unused,
    provider,
  );
  const settlements = new SettlementService(
    prisma,
    unused,
    wallets as never,
    unused,
    repository,
    unused,
    unused,
    unused,
    provider,
  );
  const context = createSystemContext({
    organizationId,
    correlationId: 'COR_1',
    callerService: 'marketplace-service',
  });
  const denied = { code: 'UPSTREAM_UNAVAILABLE' };
  expect(service.isSimulated()).toBe(true);
  provider.simulated = false;
  expect(service.isSimulated()).toBe(false);
  await runWithContext(context, async () => {
    const dto = createTransactionSchema.parse({
      transactionType,
      holdFunds: true,
      counterpartyOrganizationId: row.counterpartyOrganizationId,
      grossAmountMinor: '1000',
      sourceType: 'ORDER',
      sourceReference: 'ORD_1',
      holdNotAfter: '2031-01-01T00:00:00.000Z',
    });
    await expect(service.create(dto)).rejects.toMatchObject(denied);
    await expect(service.authoriseSettlement('TX_1')).rejects.toMatchObject(denied);
    await expect(service.cancel('TX_1', 'cancel')).rejects.toMatchObject(denied);
    row.status = 'DISPUTED';
    await expect(service.resolveDispute('TX_1', { resolution: 'release' })).rejects.toMatchObject(
      denied,
    );
    await expect(service.refund('TX_1', 'refund')).rejects.toMatchObject(denied);
    row.status = 'PENDING_SETTLEMENT';
    await expect(settlements.settle('TX_1', 'marketplace-service')).rejects.toMatchObject(denied);
  });
  expect(wallets.getOrOpen).not.toHaveBeenCalled();
  expect(tx.transaction.updateMany).not.toHaveBeenCalled();
  expect(tx.$executeRaw).toHaveBeenCalledTimes(1); // Settlement savepoint only.
});
