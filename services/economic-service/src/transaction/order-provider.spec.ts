import { createSystemContext, RastaError, runWithContext } from '@rasta/nest-common';
import type { ProvinceProfileInput } from '../config/province-profile';
import type { AccountPurpose } from '../generated/prisma';
import { isPlatformPurpose } from '../ledger/accounts';
import { SettlementController } from '../settlement/settlement.controller';
import { SettlementService, type SettlementRow } from '../settlement/settlement.service';
import { IdempotencyStore } from '../shared/idempotency';
import { toTransactionDetailView } from '../shared/views';
import { WalletRepository } from '../wallet/wallet.repository';
import { HOLD_NOT_FUNDED, WalletService } from '../wallet/wallet.service';
import { createTransactionSchema } from './dto';
import { TransactionController } from './transaction.controller';
import { TransactionRepository } from './transaction.repository';
import { TransactionService } from './transaction.service';

const parts = { provinceId: 'sample', modules: ['parts'] };
const rfq = { provinceId: 'sample', modules: ['procurement', 'rfq'] };
const allOrders = { provinceId: 'sample', modules: ['parts', 'procurement', 'rfq'] };
const rewards = { provinceId: 'sample', modules: ['rewards'] };
const disabled = { code: 'FORBIDDEN', message: 'Parts orders are disabled for this deployment' };
const order = 'MARKETPLACE_ORDER';
const payer = 'ORG-BUYER';
const payee = 'ORG-SELLER';
const id = 'TX_1';
const key = 'order-command-key';
const saga = createSystemContext({
  organizationId: payer,
  correlationId: 'COR_1',
  callerService: 'marketplace-service',
});
const admin = (organizationId: string) => ({
  correlationId: 'COR_2',
  requestId: 'REQ_1',
  startedAt: Date.now(),
  authType: 'USER' as const,
  userId: 'USR_1',
  organizationId,
  organizationIds: [organizationId],
  roles: ['ORGANIZATION_ADMIN'],
});
const dto = createTransactionSchema.parse({
  transactionType: order,
  holdFunds: true,
  counterpartyOrganizationId: payee,
  grossAmountMinor: '1000',
  sourceType: 'ORDER',
  sourceReference: 'ORD_1',
  holdNotAfter: '2031-01-01T00:00:00.000Z',
});
const orderFact = {
  organizationId: payer,
  counterpartyOrganizationId: payee,
  transactionType: order,
  grossAmountMinor: 1000n,
  currency: 'IRR',
  occurredAt: new Date('2026-01-01T00:00:00Z'),
  sourceType: 'ORDER',
  sourceReference: 'ORD_1',
  causationId: 'EVT_1',
} as const;

function fixture(profile: ProvinceProfileInput, transactionType = order, store?: IdempotencyStore) {
  const provider = { simulated: true };
  const env = {
    RASTA_PROVINCE_PROFILE: profile,
    ECONOMIC_REFUND_BY_PAYEE_ENABLED: true,
  } as never;
  const row = {
    id,
    organizationId: payer,
    transactionType,
    businessLine: null as string | null,
    status: 'HELD',
    fundsHeld: true,
    settlementBarred: false,
    grossAmountMinor: orderFact.grossAmountMinor as bigint,
    currency: 'IRR',
    counterpartyOrganizationId: payee,
  };
  const journal = { findFirst: jest.fn(), findMany: jest.fn() };
  const walletHold = { findMany: jest.fn() };
  const ledgerEntry = { findMany: jest.fn() };
  const history = {
    settlement: { findFirst: jest.fn(), findMany: jest.fn() },
    transaction: { findFirst: jest.fn(), findMany: jest.fn() },
  };
  const commissions = { pricingOf: jest.fn(), chargeFor: jest.fn(), record: jest.fn() };
  const tx = {
    settlement: { create: jest.fn() },
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn(),
    transaction: { updateMany: jest.fn(), findFirst: jest.fn().mockResolvedValue(row) },
    walletHold: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn() },
    ledgerEntry: { findMany: jest.fn() },
    journal: { findFirst: jest.fn().mockResolvedValue(null) },
    idempotencyKey: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const beginTransaction = jest.fn((run: (client: typeof tx) => Promise<unknown>) => run(tx));
  const client = { journal, walletHold, ledgerEntry, ...history, $queryRaw: jest.fn() };
  const prisma = { client, transaction: beginTransaction } as never;
  const repository = {
    lockForUpdate: jest.fn(async () => row),
    findByIdForParty: jest.fn(async (): Promise<typeof row | null> => row),
    findBySource: jest.fn().mockResolvedValue(row),
    findByIdempotencyKey: jest.fn(),
    heldProven: async () => new Set([id]),
    create: jest.fn(),
    createForSource: jest.fn(),
    transition: jest.fn(),
  };
  const wallet = { id: 'WAL_1', organizationId: payer, currency: row.currency };
  const hold = {
    id: 'HOLD_1',
    placedJournalId: 'JRN_HELD',
    status: 'ACTIVE',
    walletId: wallet.id,
    organizationId: payer,
    reference: id,
    referenceType: 'TRANSACTION',
    amountMinor: row.grossAmountMinor,
    currency: wallet.currency,
  };
  const proofs = new WalletRepository(prisma);
  const walletRepository = {
    findByOrganizationUnscoped: jest.fn().mockResolvedValue(wallet),
    recomputeFromLedger: jest.fn(),
    lock: jest.fn().mockResolvedValue([wallet]),
    findActiveHold: jest.fn().mockResolvedValue(hold),
    isHoldFunded: jest.fn(proofs.isHoldFunded.bind(proofs)),
  };
  const wallets = {
    getOrOpen: jest.fn(),
    placeHold: jest.fn(),
    refundHold: jest.fn(),
    resolveCounterpartyWallet: jest.fn(),
    markHoldReleased: jest.fn(),
  };
  const ledger = {
    ownerOf: (purpose: AccountPurpose, organizationId: string) =>
      isPlatformPurpose(purpose) ? 'ORG-PLATFORM' : organizationId,
    post: jest.fn(),
    enqueue: jest.fn(),
    resolveAccount: jest.fn(),
  };
  const hierarchy = { withinVersion: jest.fn().mockResolvedValue(null) };
  const service = new TransactionService(
    prisma,
    repository as never,
    wallets as never,
    walletRepository as never,
    env,
    ledger as never,
    commissions as never,
    hierarchy as never,
    provider,
  );
  const settlements = new SettlementService(
    prisma,
    ledger as never,
    wallets as never,
    walletRepository as never,
    repository as never,
    commissions as never,
    hierarchy as never,
    env,
    provider,
  );
  const replay = {
    run: (
      _route: string,
      _key: string,
      _body: unknown,
      _status: number,
      _work: unknown,
      options: { mayReplay: () => Promise<void> },
    ) => options.mayReplay(),
  };
  const grantFor = jest.fn();
  const controller = new SettlementController(
    settlements,
    service,
    { grantFor } as never,
    store ?? (replay as never),
    hierarchy as never,
  );
  const settle = () => controller.settle(key, { transactionId: id });
  function expectNoEffects(fundingHoldId?: string): void {
    const { isHoldFunded, ...walletOperations } = walletRepository;
    expect(isHoldFunded.mock.calls).toEqual(fundingHoldId ? [[client, fundingHoldId]] : []);
    for (const effect of [
      ...Object.values(walletOperations),
      ...Object.values(wallets),
      ledger.post,
      ledger.enqueue,
      ledger.resolveAccount,
      ...Object.values(commissions),
      tx.settlement.create,
      repository.create,
      repository.createForSource,
      repository.transition,
      tx.transaction.updateMany,
    ])
      expect(effect).not.toHaveBeenCalled();
  }
  return {
    service,
    client,
    beginTransaction,
    hierarchy,
    settlements,
    provider,
    row,
    tx,
    ledger,
    journal,
    walletHold,
    ledgerEntry,
    history,
    commissions,
    walletRepository,
    wallet,
    hold,
    wallets,
    repository,
    settle,
    grantFor,
    expectNoEffects,
  };
}

it.each([
  { source: 'validated object', profile: parts },
  { source: 'JSON', profile: JSON.stringify(parts) },
])('admits simulated order creation and settlement with a $source profile', async ({ profile }) => {
  const { service, settlements, row, wallets, walletRepository, tx, repository, ledger } =
    fixture(profile);
  const stop = new Error('test stops at the wallet boundary');
  wallets.getOrOpen.mockRejectedValue(stop);
  walletRepository.findByOrganizationUnscoped.mockRejectedValue(stop);

  await runWithContext(saga, async () => {
    await expect(service.create(dto)).rejects.toBe(stop);
    row.status = 'PENDING_SETTLEMENT';
    await expect(settlements.settle(id, 'marketplace-service')).rejects.toBe(stop);
  });
  expect(wallets.getOrOpen).toHaveBeenCalledWith('IRR');
  expect(walletRepository.findByOrganizationUnscoped).toHaveBeenCalledWith(tx, payer, 'IRR');
  expect(repository.create).not.toHaveBeenCalled();
  expect(tx.settlement.create).not.toHaveBeenCalled();
  expect(ledger.post).not.toHaveBeenCalled();
});

it.each([
  { profile: parts, simulated: false, denied: { code: 'UPSTREAM_UNAVAILABLE' } },
  { profile: rewards, simulated: true, denied: disabled },
])(
  'blocks order commands and replays for $profile when simulated=$simulated',
  async ({ profile, simulated, denied }) => {
    const { service, settlements, provider, row, tx, settle, expectNoEffects } = fixture(profile);
    expect(service.isSimulated()).toBe(true);
    provider.simulated = simulated;
    expect(service.isSimulated()).toBe(simulated);
    await runWithContext(saga, async () => {
      await expect(service.create(dto)).rejects.toMatchObject(denied);
      await expect(service.authoriseSettlement(id)).rejects.toMatchObject(denied);
      await expect(service.cancel(id, 'cancel')).rejects.toMatchObject(denied);
      for (const act of [
        'READ',
        'AUTHORISE_SETTLEMENT',
        'REFUND',
        'CANCEL',
        'RESOLVE_DISPUTE',
      ] as const) {
        await expect(service.assertMayReplay(id, act)).rejects.toMatchObject(denied);
      }
      if (simulated) {
        await expect(service.dispute(id, { reason: 'problem' })).rejects.toMatchObject(denied);
        await expect(service.assertMayReplay(id, 'DISPUTE')).rejects.toMatchObject(denied);
      } else {
        await expect(service.assertMayReplay(id, 'DISPUTE')).resolves.toBeUndefined();
      }
      row.status = 'DISPUTED';
      await expect(service.resolveDispute(id, { resolution: 'release' })).rejects.toMatchObject(
        denied,
      );
      await expect(service.refund(id, 'refund')).rejects.toMatchObject(denied);
      row.status = 'PENDING_SETTLEMENT';
      await expect(settlements.settle(id, 'marketplace-service')).rejects.toMatchObject(denied);
      row.status = 'SETTLED';
      await expect(settle()).rejects.toMatchObject(denied);
    });
    expectNoEffects();
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1); // Settlement savepoint only.
  },
);

it.each([
  [order, 'ORDER', rewards],
  ['MAINTENANCE_SERVICE', 'MAINTENANCE', rewards],
  ['CONSTRUCTION_STATEMENT', 'STATEMENT', rewards],
  ['PROCUREMENT_ORDER', 'PURCHASE_ORDER', rfq],
] as const)(
  'blocks disabled %s obligations before looking up an event duplicate',
  async (transactionType, sourceType, profile) => {
    const { service, tx, repository, expectNoEffects } = fixture(profile);
    await runWithContext(saga, async () => {
      await expect(
        service.recordAuthorisedObligation(tx as never, {
          ...orderFact,
          transactionType,
          businessLine: null,
          sourceType,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
    expect(repository.findBySource).not.toHaveBeenCalled();
    expectNoEffects();
  },
);

it('refuses disabled creation before claiming a key or replaying a terminal refusal', async () => {
  const { service, expectNoEffects } = fixture(rewards);
  const store = { run: jest.fn() };
  const controller = new TransactionController(service, store as never);
  await runWithContext(saga, async () => {
    await expect(controller.create(key, dto)).rejects.toMatchObject(disabled);
  });
  expect(store.run).not.toHaveBeenCalled();
  expectNoEffects();
});

it.each([
  rewards,
  { ...parts, modules: ['parts', 'parts'] },
  { ...parts, modules: ['parts', 'rfq'] },
  { ...parts, modules: ['parts', 'unknown'] },
  { ...parts, unexpected: true },
  undefined,
  '{',
  '{"provinceId":"a","modules":["procurement"],"mod\\u0075les" : ["parts"]}',
  '{"\\u006dodules":["procurement"],"provinceId":"a","modules":["parts"]}',
  '{"modules":["parts"],"\\u006dodules":["procurement"],"provinceId":"a"}',
  '{"modules":["parts"],"modules":["parts"],"provinceId":"a"}',
  '{"provinceId":"a","modules":["parts"],"provinceId":"a"}',
  '{"province\\u0049d":"a","provinceId":"b","modules":["parts"]}',
  '{"provinceId":"a\\ud800","modules":["parts"]}',
  '{"provinceId":"\\udfff","modules":["parts"]}',
  JSON.stringify({ provinceId: 'sample', modules: ['parts', 'parts'] }),
  JSON.stringify({ provinceId: 'sample', modules: ['parts', 'rfq'] }),
  JSON.stringify({ provinceId: 'sample', modules: ['parts', 'unknown'] }),
])('blocks an authorized payee admin before touching escrow with profile %s', async (profile) => {
  const { service, expectNoEffects } = fixture(profile);
  await runWithContext(admin(payee), async () => {
    await expect(service.refund(id, 'refund')).rejects.toMatchObject(disabled);
    await expect(service.assertMayReplay(id, 'REFUND')).rejects.toMatchObject(disabled);
  });
  expectNoEffects();
});

it.each([parts, rewards])('conceals other tenants’ orders under %s', async (profile) => {
  const { service, settle, expectNoEffects } = fixture(profile);
  const hidden = { code: 'NOT_FOUND' };
  await runWithContext(admin('ORG-OTHER'), async () => {
    await expect(service.refund(id, 'refund')).rejects.toMatchObject(hidden);
    await expect(service.assertMayReplay(id, 'REFUND')).rejects.toMatchObject(hidden);
    await expect(service.assertMayReplay(id, 'READ')).rejects.toMatchObject(hidden);
    await expect(settle()).rejects.toMatchObject(hidden);
  });
  expectNoEffects();
});

// Keep the real wallet read and compensation in the transaction's unit of work.
function useRefundWallet(setup: ReturnType<typeof fixture>, change: object = {}) {
  const repository = {
    findHoldById: jest.fn().mockResolvedValue({ ...setup.hold, ...change }),
    isHoldFunded: jest.fn().mockResolvedValue(true),
    resolveHold: jest.fn().mockResolvedValue(1),
    recomputeFromLedger: setup.walletRepository.recomputeFromLedger,
  };
  const wallets = new WalletService(
    repository as never,
    setup.ledger as never,
    {} as never,
    { RASTA_PROVINCE_PROFILE: parts } as never,
  );
  setup.wallets.refundHold.mockImplementation(wallets.refundHold.bind(wallets));
  return repository;
}

describe('transaction refund evidence', () => {
  const mismatches = [
    ['short hold', { amountMinor: orderFact.grossAmountMinor - 1n }],
    ['excess hold', { amountMinor: orderFact.grossAmountMinor + 1n }],
    ['different reference', { reference: 'TX_2' }],
    ['different currency', { currency: 'USD' }],
  ] as const;

  it.each(mismatches)('rejects a %s before requesting compensation', async (_, change) => {
    const setup = fixture(parts);
    Object.assign(setup.hold, change);
    await expect(
      runWithContext(admin(payee), () => setup.service.refund(id, 'refund')),
    ).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
    });
    expect(setup.wallets.refundHold).not.toHaveBeenCalled();
    expect(setup.repository.transition).not.toHaveBeenCalled();
    expect(setup.ledger.enqueue).not.toHaveBeenCalled();
  });

  it.each(mismatches)('rejects a %s on the wallet re-read before posting', async (_, change) => {
    const setup = fixture(parts);
    const repository = useRefundWallet(setup, change);
    await expect(
      runWithContext(admin(payee), () => setup.service.refund(id, 'refund')),
    ).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
    });
    expect(repository.findHoldById).toHaveBeenCalledWith(setup.tx, setup.hold.id, payer);
    expect(repository.isHoldFunded).not.toHaveBeenCalled();
    expect(repository.resolveHold).not.toHaveBeenCalled();
    expect(repository.recomputeFromLedger).not.toHaveBeenCalled();
    expect(setup.ledger.resolveAccount).not.toHaveBeenCalled();
    expect(setup.ledger.post).not.toHaveBeenCalled();
    expect(setup.repository.transition).not.toHaveBeenCalled();
    expect(setup.ledger.enqueue).not.toHaveBeenCalled();
  });

  it.each([{ currency: 'USD' }, { organizationId: payee }, { id: 'WAL_2' }])(
    'rejects a substituted locked wallet %j',
    async (change) => {
      const setup = fixture(parts);
      setup.walletRepository.lock.mockResolvedValue([{ ...setup.wallet, ...change }]);
      await expect(
        runWithContext(admin(payee), () => setup.service.refund(id, 'refund')),
      ).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(setup.walletRepository.findActiveHold).not.toHaveBeenCalled();
      expect(setup.wallets.refundHold).not.toHaveBeenCalled();
      expect(setup.repository.transition).not.toHaveBeenCalled();
    },
  );

  it.each([null, { amountMinor: orderFact.grossAmountMinor - 1n }])(
    'does not transition or announce an incomplete compensation (%p)',
    async (result) => {
      const setup = fixture(parts);
      setup.wallets.refundHold.mockResolvedValue(result);
      await expect(
        runWithContext(admin(payee), () => setup.service.refund(id, 'refund')),
      ).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(setup.wallets.refundHold).toHaveBeenCalledTimes(1);
      expect(setup.repository.transition).not.toHaveBeenCalled();
      expect(setup.ledger.enqueue).not.toHaveBeenCalled();
    },
  );
});

it.each<[ProvinceProfileInput, string, string | null]>([
  [parts, order, null],
  [rfq, 'PROCUREMENT_ORDER', null],
  [JSON.stringify(allOrders), 'PROCUREMENT_ORDER', 'PARTS'],
  [allOrders, order, 'PROCUREMENT'],
])(
  'allows eligible refund access under %s for %s with line %s',
  async (profile, transactionType, line) => {
    const { service, wallets, settle, row } = fixture(profile, transactionType);
    row.businessLine = line;
    const stop = new Error('test stops at the wallet boundary');
    wallets.refundHold.mockRejectedValue(stop);
    await runWithContext(admin(payee), async () => {
      await expect(service.assertMayReplay(id, 'READ')).resolves.toBeUndefined();
      await expect(service.assertMayReplay(id, 'REFUND')).resolves.toBeUndefined();
      await expect(service.refund(id, 'refund')).rejects.toBe(stop);
    });
    expect(wallets.refundHold).toHaveBeenCalledTimes(1);
    expect(wallets.refundHold).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        transactionId: id,
        referenceType: 'TRANSACTION',
        grossAmountMinor: row.grossAmountMinor,
      }),
    );
    await runWithContext(admin(payer), async () => {
      // An eligible payer reaches replay verification, but HELD cannot prove a settlement.
      await expect(settle()).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Inconsistent settlement evidence',
      });
    });
  },
);

const commands = ['authorise', 'dispute', 'resolveDispute', 'refund', 'cancel'] as const;
const union = { ...admin('ORG-UNION'), roles: ['UNION_ADMIN'] };

function commandFixture(
  profile: ProvinceProfileInput,
  keyState: 'fresh' | 'conflicting' | 'retained',
  type = order,
) {
  const store = new IdempotencyStore({} as never, {} as never);
  const setup = fixture(profile, type, store);
  const claim = jest.spyOn(store, 'claim');
  if (keyState === 'conflicting') claim.mockRejectedValue(RastaError.idempotencyKeyReused());
  else if (keyState === 'retained')
    claim.mockResolvedValue({ kind: 'REPLAY', status: 200, body: { id } });
  else claim.mockResolvedValue({ kind: 'PROCEED', token: 'claim-token' });
  const release = jest.spyOn(store, 'release').mockResolvedValue(undefined);
  const run = jest.spyOn(store, 'run');
  const controller = new TransactionController(setup.service, store);
  const issue = (command: (typeof commands)[number]) => {
    if (command === 'authorise') return controller.authorise(id, key);
    if (command === 'resolveDispute')
      return controller.resolveDispute(id, key, { resolution: 'resolved' });
    return controller[command](id, key, { reason: 'requested' });
  };
  return { ...setup, controller, issue, run, claim, release };
}

describe('settlement authorisation under the payer wallet lock', () => {
  function expectRefused(setup: ReturnType<typeof commandFixture>): void {
    expect(setup.repository.transition).not.toHaveBeenCalled();
    expect(setup.ledger.enqueue).not.toHaveBeenCalled();
    expect(setup.ledger.post).not.toHaveBeenCalled();
    expect(setup.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(setup.release).toHaveBeenCalledTimes(1);
  }

  it.each([
    ['missing', null],
    ['released', { status: 'RELEASED' }],
    ['payee-owned', { organizationId: payee }],
    ['another wallet', { walletId: 'WAL_2' }],
    ['another purpose', { referenceType: 'PAYMENT_INTENT' }],
    ['another transaction', { reference: 'TX_2' }],
    ['wrong currency', { currency: 'USD' }],
    ['short', { amountMinor: orderFact.grossAmountMinor - 1n }],
    ['excess', { amountMinor: orderFact.grossAmountMinor + 1n }],
    ['no original journal', { placedJournalId: null }],
  ] as const)('rejects a hold with %s evidence before querying funding', async (_, change) => {
    const setup = commandFixture(parts, 'fresh');
    setup.walletRepository.findActiveHold.mockResolvedValue(change && { ...setup.hold, ...change });
    await expect(runWithContext(saga, () => setup.issue('authorise'))).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
    });
    expect(setup.walletRepository.isHoldFunded).not.toHaveBeenCalled();
    expectRefused(setup);
  });

  it.each(['HELD', 'CREATED'])(
    'rejects unproven funding on %s with an active hold',
    async (status) => {
      const setup = commandFixture(parts, 'fresh');
      setup.row.status = status;
      setup.tx.$queryRaw.mockResolvedValueOnce([{ funded: false }]);
      await expect(runWithContext(saga, () => setup.issue('authorise'))).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
      });
      expect(setup.walletRepository.isHoldFunded).toHaveBeenCalledWith(setup.tx, setup.hold.id);
      expectRefused(setup);
    },
  );

  it.each(['HELD', 'CREATED'])('refuses %s after its hold disappeared', async (status) => {
    const setup = commandFixture(parts, 'fresh');
    Object.assign(setup.row, { status, fundsHeld: false, settlementBarred: status === 'CREATED' });
    await expect(runWithContext(saga, () => setup.issue('authorise'))).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
    });
    expectRefused(setup);
  });

  it('hides a change of payer under lock before accessing any wallet', async () => {
    const setup = commandFixture(parts, 'fresh');
    setup.repository.lockForUpdate.mockResolvedValueOnce({
      ...setup.row,
      organizationId: 'ORG-OTHER',
    });
    await expect(
      runWithContext(admin(payer), () => setup.issue('authorise')),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(setup.walletRepository.findByOrganizationUnscoped).not.toHaveBeenCalled();
    expectRefused(setup);
  });

  it('refuses revoked union authority after checking the locked payer funds', async () => {
    const setup = commandFixture(parts, 'fresh');
    const { hierarchy, tx, walletRepository } = setup;
    hierarchy.withinVersion
      .mockResolvedValueOnce({ hierarchyVersion: 1 })
      .mockResolvedValueOnce({ hierarchyVersion: 2 });
    tx.$queryRaw.mockResolvedValueOnce([{ funded: true }]);
    await expect(runWithContext(union, () => setup.issue('authorise'))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(hierarchy.withinVersion).toHaveBeenCalledTimes(3);
    expect(walletRepository.isHoldFunded.mock.invocationCallOrder[0]!).toBeLessThan(
      hierarchy.withinVersion.mock.invocationCallOrder[2]!,
    );
    expectRefused(setup);
  });
});

it.each([
  [parts, order, 'PROCUREMENT'],
  [{ ...parts, modules: ['parts', 'procurement'] }, order, 'PROCUREMENT'],
  [rfq, 'PROCUREMENT_ORDER', 'PARTS'],
  [parts, 'PROCUREMENT_ORDER', 'PARTS'],
  [rfq, order, 'PROCUREMENT'],
  [allOrders, order, 'UNKNOWN'],
] as const)('checks both dimensions under %p for %s with %s', async (profile, type, line) => {
  const setup = commandFixture(profile, 'retained', type);
  setup.row.businessLine = line;
  const denied = { code: 'FORBIDDEN' };
  await runWithContext(saga, async () => {
    await expect(setup.service.assertMayReplay(id, 'READ')).rejects.toMatchObject(denied);
    for (const command of commands)
      await expect(setup.issue(command)).rejects.toMatchObject(denied);
    await expect(setup.settle()).rejects.toMatchObject(denied);
    await expect(setup.settlements.settle(id, 'marketplace-service')).rejects.toMatchObject(denied);
  });
  await runWithContext(admin(payee), async () => {
    await expect(setup.service.refund(id, 'refund')).rejects.toMatchObject(denied);
    await expect(setup.service.assertMayReplay(id, 'REFUND')).rejects.toMatchObject(denied);
  });
  await runWithContext(admin('ORG-OTHER'), async () => {
    await expect(setup.service.refund(id, 'refund')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  expect(setup.claim).not.toHaveBeenCalled();
  expect(setup.grantFor).not.toHaveBeenCalled();
  setup.expectNoEffects();
});

describe.each([...commands, 'settle'] as const)('%s after preflight', (command) => {
  it.each(['fresh', 'retained'] as const)(
    'rechecks the stored line for a %s key',
    async (state) => {
      const setup = commandFixture(parts, state);
      setup.row.businessLine = 'PROCUREMENT';
      setup.repository.findByIdForParty.mockResolvedValueOnce({
        ...setup.row,
        businessLine: 'PARTS',
      });
      await runWithContext(command === 'refund' ? admin(payee) : saga, async () => {
        await expect(
          command === 'settle' ? setup.settle() : setup.issue(command),
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'Transaction business line is disabled',
        });
      });
      expect(setup.claim).toHaveBeenCalledTimes(1);
      expect(setup.repository.lockForUpdate).toHaveBeenCalledTimes(state === 'fresh' ? 1 : 0);
      expect(setup.release).toHaveBeenCalledTimes(state === 'fresh' ? 1 : 0);
      expect(setup.grantFor).not.toHaveBeenCalled();
      expect(setup.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
      setup.expectNoEffects();
    },
  );
});

it('checks the recorded commission line on command replay', async () => {
  const setup = commandFixture(parts, 'retained');
  Object.assign(setup.row, { commission: { businessLine: 'PROCUREMENT' } });
  await runWithContext(admin(payee), async () => {
    await expect(setup.service.assertMayReplay(id, 'READ')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(setup.issue('refund')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  expect(setup.claim).not.toHaveBeenCalled();
  setup.expectNoEffects();
});

it.each([
  [parts, 'PROCUREMENT'],
  [{ ...parts, modules: ['parts', 'procurement'] }, 'PROCUREMENT'],
  [JSON.stringify(parts), 'INSURANCE'],
  [rfq, 'PROCUREMENT'],
] as const)(
  'rejects order creation under %p with %s before replay or effects',
  async (profile, businessLine) => {
    const setup = commandFixture(profile, 'retained');
    const { controller, service, repository, tx } = setup;
    const input = createTransactionSchema.parse({ ...dto, businessLine });
    const denied = { code: 'FORBIDDEN' };
    await runWithContext(saga, async () => {
      await expect(controller.create(key, input)).rejects.toMatchObject(denied);
      await expect(service.create(input)).rejects.toMatchObject(denied);
      await expect(service.creationReplayEvidence(key, input)).rejects.toMatchObject(denied);
      await expect(
        service.recordAuthorisedObligation(tx as never, { ...orderFact, businessLine }),
      ).rejects.toMatchObject(denied);
    });
    expect(setup.run).not.toHaveBeenCalled();
    expect(setup.claim).not.toHaveBeenCalled();
    expect(repository.findByIdempotencyKey).not.toHaveBeenCalled();
    expect(repository.findBySource).not.toHaveBeenCalled();
    expect(setup.beginTransaction).not.toHaveBeenCalled();
    setup.expectNoEffects();
  },
);

it('does not interpret a missing event line as an explicit legacy null', async () => {
  const { service, tx, repository, expectNoEffects } = fixture(parts);
  await expect(
    // @ts-expect-error A malformed event input omits the required nullable dimension.
    service.recordAuthorisedObligation(tx as never, orderFact),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(repository.findBySource).not.toHaveBeenCalled();
  expectNoEffects();
});

it.each([
  [parts, null],
  [parts, 'PARTS'],
  [allOrders, 'PROCUREMENT'],
] as const)('preserves the selected order line under %p with %s', async (profile, businessLine) => {
  const { service, tx, repository, commissions } = fixture(profile);
  const stop = new Error('test stops at pricing');
  repository.findBySource.mockResolvedValue(null);
  commissions.pricingOf.mockRejectedValue(stop);
  await runWithContext(saga, async () => {
    service.assertCanCreate(businessLine === null ? dto : { ...dto, businessLine });
    await expect(
      service.recordAuthorisedObligation(tx as never, { ...orderFact, businessLine }),
    ).rejects.toBe(stop);
  });
  expect(repository.findBySource).toHaveBeenCalledWith(
    tx,
    payer,
    'ORDER',
    orderFact.sourceReference,
  );
  expect(commissions.pricingOf).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({ organizationId: payee, transactionType: order, businessLine }),
  );
  expect(repository.createForSource).not.toHaveBeenCalled();
});

it('scopes the source lookup to the payer and loads the retained commission line', async () => {
  const findFirst = jest.fn().mockResolvedValue(null);
  const tx = { transaction: { findFirst } };
  const repository = new TransactionRepository({ client: tx } as never);
  const { sourceType, sourceReference } = orderFact;
  await runWithContext(saga, () =>
    repository.findBySource(tx as never, payer, sourceType, sourceReference),
  );
  expect(findFirst).toHaveBeenCalledWith({
    where: { organizationId: payer, sourceType, sourceReference },
    select: expect.objectContaining({ commission: { select: { businessLine: true } } }),
  });
});

describe.each(['existing row', 'concurrent winner'])(
  'authorised obligation replay — %s',
  (path) => {
    const concurrent = path === 'concurrent winner';
    const fact = {
      ...orderFact,
      businessLine: 'PARTS',
      grossAmountMinor: 9_007_199_254_740_993n,
    } as const;

    function replay(changes: Record<string, unknown>, businessLine: 'PARTS' | null = 'PARTS') {
      const { service, repository, tx, commissions, ledger } = fixture(allOrders);
      const stored = {
        ...fact,
        id,
        businessLine,
        status: 'SETTLED',
        occurredAt: new Date('2026-01-01T03:30:00+03:30'),
        ...changes,
      };
      if (concurrent) {
        repository.findBySource.mockResolvedValueOnce(null);
        repository.createForSource.mockResolvedValue(false);
      }
      repository.findBySource.mockResolvedValue(stored);
      const result = runWithContext(saga, () =>
        service.recordAuthorisedObligation(tx as never, {
          ...fact,
          businessLine,
          causationId: 'EVT_REDELIVERY',
        }),
      );
      function checkEffects(): void {
        expect(repository.findBySource.mock.calls).toEqual(
          Array(concurrent ? 2 : 1).fill([tx, payer, fact.sourceType, fact.sourceReference]),
        );
        expect(commissions.pricingOf).toHaveBeenCalledTimes(concurrent ? 1 : 0);
        expect(repository.createForSource).toHaveBeenCalledTimes(concurrent ? 1 : 0);
        expect(repository.transition).not.toHaveBeenCalled();
        expect(ledger.enqueue).not.toHaveBeenCalled();
        expect(ledger.post).not.toHaveBeenCalled();
      }
      return { result, checkEffects };
    }

    it.each(['PARTS', null] as const)(
      'accepts an equivalent redelivery with line %s',
      async (line) => {
        const { result, checkEffects } = replay({}, line);
        await expect(result).resolves.toEqual({ id, created: false });
        checkEffects();
      },
    );

    it.each([
      ['payer', { organizationId: 'ORG-OTHER' }],
      ['source type', { sourceType: 'OTHER' }],
      ['reference', { sourceReference: 'ORD_OTHER' }],
      ['selected type', { transactionType: 'PROCUREMENT_ORDER' }],
      ['selected line', { businessLine: 'PROCUREMENT' }],
      ['absent line', { businessLine: null }],
      ['payee', { counterpartyOrganizationId: 'ORG-OTHER' }],
      ['amount', { grossAmountMinor: fact.grossAmountMinor - 1n }],
      ['currency', { currency: 'USD' }],
      ['instant', { occurredAt: new Date(fact.occurredAt.getTime() + 1) }],
    ] as const)('withholds the ID for a different %s', async (_field, changes) => {
      const { result, checkEffects } = replay(changes);
      await expect(result).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'Inconsistent obligation for this source fact',
        details: undefined,
        internalContext: undefined,
      });
      checkEffects();
    });

    it.each([
      { transactionType: 'MAINTENANCE_SERVICE' },
      { businessLine: 'INSURANCE' },
      { commission: { businessLine: 'INSURANCE' } },
    ])('refuses disabled stored dimensions %p', async (changes) => {
      const { result, checkEffects } = replay(changes);
      await expect(result).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.not.stringContaining(id),
      });
      checkEffects();
    });
  },
);

it.each<[ProvinceProfileInput, string]>([
  [parts, 'PROCUREMENT_ORDER'],
  [rewards, 'PROCUREMENT_ORDER'],
  [{ provinceId: 'sample', modules: ['procurement'] }, 'PROCUREMENT_ORDER'],
  [{ provinceId: 'sample', modules: ['parts', 'procurement'] }, 'PROCUREMENT_ORDER'],
  [{ provinceId: 'sample', modules: ['rewards', 'procurement'] }, 'PROCUREMENT_ORDER'],
  [undefined, 'PROCUREMENT_ORDER'],
  ['{', 'PROCUREMENT_ORDER'],
  [{ provinceId: 'sample', modules: ['rfq'] }, 'PROCUREMENT_ORDER'],
  [allOrders, 'MAINTENANCE_SERVICE'],
  [allOrders, 'LOGISTICS'],
  [allOrders, 'CONSTRUCTION_STATEMENT'],
])('denies %s without consulting retained keys or moving money for %s', async (profile, type) => {
  const { controller, service, issue, settle, settlements, run, claim, grantFor, expectNoEffects } =
    commandFixture(profile, 'retained', type);
  const input = createTransactionSchema.parse({
    transactionType: type,
    counterpartyOrganizationId: payee,
    grossAmountMinor: '1000',
    holdFunds: true,
  });
  const denied = { code: 'FORBIDDEN' };
  await runWithContext(admin(payer), async () => {
    await expect(controller.create(key, input)).rejects.toMatchObject(denied);
    await expect(service.create(input)).rejects.toMatchObject(denied);
    await expect(service.assertMayReplay(id, 'READ')).rejects.toMatchObject(denied);
    for (const command of commands) await expect(issue(command)).rejects.toMatchObject(denied);
    await expect(settle()).rejects.toMatchObject(denied);
    await expect(settlements.settle(id, 'USR_1')).rejects.toMatchObject(denied);
  });
  await runWithContext(admin(payee), async () => {
    await expect(service.refund(id, 'refund')).rejects.toMatchObject(denied);
  });
  await runWithContext(admin('ORG-OTHER'), async () => {
    await expect(service.assertMayReplay(id, 'READ')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  expect(run).not.toHaveBeenCalled();
  expect(claim).not.toHaveBeenCalled();
  expect(grantFor).not.toHaveBeenCalled();
  expectNoEffects();
});

describe('grouped origination', () => {
  const procurement = createSystemContext({
    organizationId: payer,
    correlationId: 'COR_3',
    callerService: 'procurement-service',
  });
  const contract = createSystemContext({
    organizationId: payer,
    correlationId: 'COR_4',
    callerService: 'contract-service',
  });
  const po = { sourceType: 'PURCHASE_ORDER', sourceReference: 'PO_SAMPLE' };
  it.each([
    { name: 'administrator without a PO', caller: admin(payer), terms: {} },
    { name: 'contract service without a PO', caller: contract, terms: {} },
    { name: 'another tenant claiming the PO', caller: admin('ORG-OTHER'), terms: po },
    {
      name: 'marketplace source',
      caller: saga,
      terms: { sourceType: 'ORDER', sourceReference: 'ORD_1' },
    },
    { name: 'unverified PO', caller: procurement, terms: po },
    { name: 'substituted amount', caller: procurement, terms: { ...po, grossAmountMinor: '1' } },
    {
      name: 'substituted payee',
      caller: procurement,
      terms: { ...po, counterpartyOrganizationId: 'ORG-OTHER' },
    },
    { name: 'obligation without a hold', caller: procurement, terms: { ...po, holdFunds: false } },
  ])('refuses $name before replay or financial effects', async ({ caller, terms }) => {
    const type = 'PROCUREMENT_ORDER';
    const { controller, service, repository, beginTransaction, run, claim, expectNoEffects } =
      commandFixture(rfq, 'retained', type);
    const input = createTransactionSchema.parse({
      transactionType: type,
      businessLine: 'PROCUREMENT',
      counterpartyOrganizationId: payee,
      grossAmountMinor: '1000',
      holdFunds: true,
      ...terms,
    });
    const denied = { code: 'FORBIDDEN', message: 'Grouped purchase order origination is disabled' };
    await runWithContext(caller, async () => {
      await expect(service.create(input)).rejects.toMatchObject(denied);
      await expect(controller.create(key, input)).rejects.toMatchObject(denied);
      await expect(service.creationReplayEvidence(key, input)).rejects.toMatchObject(denied);
    });
    expect(run).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(repository.findByIdempotencyKey).not.toHaveBeenCalled();
    expect(beginTransaction).not.toHaveBeenCalled();
    expectNoEffects();
  });
});

it.each([
  { caller: admin(payer), sourceType: undefined, sourceReference: undefined },
  { caller: admin(payer), sourceType: 'CUSTOM', sourceReference: 'ORD_1' },
  { caller: admin(payer), sourceType: 'ORDER', sourceReference: 'ORD_1' },
  { caller: saga, sourceType: 'ORDER', sourceReference: undefined },
])('requires the marketplace owner and order reference before replay %#', async (input) => {
  const { controller, service, run, claim, expectNoEffects } = commandFixture(parts, 'retained');
  const { caller, ...source } = input;
  const request = createTransactionSchema.parse({ ...dto, ...source });
  await runWithContext(caller, async () => {
    const invalid = { code: 'VALIDATION_FAILED' };
    await expect(controller.create(key, request)).rejects.toMatchObject(invalid);
    await expect(service.create(request)).rejects.toMatchObject(invalid);
  });
  expect(run).not.toHaveBeenCalled();
  expect(claim).not.toHaveBeenCalled();
  expectNoEffects();
});

describe('settlement authorization before key access', () => {
  describe.each(['fresh', 'conflicting', 'retained'] as const)('%s key', (state) => {
    it.each([
      { scenario: 'foreign party', caller: admin('ORG-OTHER'), code: 'NOT_FOUND' },
      { scenario: 'missing transaction', caller: saga, missing: true, code: 'NOT_FOUND' },
      { scenario: 'payee without payer authority', caller: admin(payee), code: 'TENANT_MISMATCH' },
      { scenario: 'revoked authority', caller: union, code: 'FORBIDDEN' },
      { scenario: 'disabled order', caller: saga, profile: rewards, code: 'FORBIDDEN' },
      {
        scenario: 'unavailable provider',
        caller: saga,
        simulated: false,
        code: 'UPSTREAM_UNAVAILABLE',
      },
    ])(
      'refuses $scenario without consulting the store',
      async ({ profile = parts, missing, simulated = true, caller, code }) => {
        const setup = commandFixture(profile, state);
        const { repository, hierarchy, settle, run, claim, release, grantFor, expectNoEffects } =
          setup;
        if (missing) repository.findByIdForParty.mockResolvedValue(null);
        setup.provider.simulated = simulated;
        await runWithContext(caller, async () => {
          await expect(settle()).rejects.toMatchObject({ code });
        });
        expect(repository.findByIdForParty).toHaveBeenCalledWith(id, undefined);
        if (caller === union)
          expect(hierarchy.withinVersion).toHaveBeenCalledWith(union.organizationId, payer);
        expect(run).not.toHaveBeenCalled();
        expect(claim).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
        expect(repository.lockForUpdate).not.toHaveBeenCalled();
        expect(grantFor).not.toHaveBeenCalled();
        expectNoEffects();
      },
    );
  });

  it.each(['fresh', 'retained'] as const)('rechecks authority after a %s claim', async (state) => {
    const { settle, row, hierarchy, claim, repository, release, grantFor, expectNoEffects } =
      commandFixture(parts, state);
    row.status = state === 'fresh' ? 'PENDING_SETTLEMENT' : 'SETTLED';
    hierarchy.withinVersion.mockResolvedValueOnce({ hierarchyVersion: 1 });
    await runWithContext(union, async () => {
      await expect(settle()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(hierarchy.withinVersion).toHaveBeenCalledTimes(2);
    expect(repository.lockForUpdate).toHaveBeenCalledTimes(state === 'fresh' ? 1 : 0);
    expect(release).toHaveBeenCalledTimes(state === 'fresh' ? 1 : 0);
    expect(grantFor).not.toHaveBeenCalled();
    expectNoEffects();
  });

  it('preserves conflicts for the authorized payer', async () => {
    const { settle, claim, expectNoEffects } = commandFixture(parts, 'conflicting');
    await runWithContext(saga, async () => {
      await expect(settle()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    });
    expect(claim).toHaveBeenCalledTimes(1);
    expectNoEffects();
  });
});

describe('settlement receipt', () => {
  function receipt() {
    const setup = commandFixture(parts, 'retained');
    const settledAt = new Date('2030-01-02T03:04:05.000Z');
    const settledBy = 'economic-service';
    const money = {
      grossAmountMinor: 1000n,
      commissionAmountMinor: 100n,
      netAmountMinor: 900n,
      currency: 'IRR',
    };
    const settlement = {
      id: 'SET_1',
      transactionId: id,
      organizationId: payer,
      payerOrganizationId: payer,
      payeeOrganizationId: payee,
      actingOrganizationId: payer,
      settledBy,
      settledAt,
      journalId: 'JRN_1',
      ...money,
    };
    const commission = {
      organizationId: payee,
      transactionId: id,
      journalId: settlement.journalId,
      ruleId: 'RULE_1',
      amountMinor: 100n,
      grossAmountMinor: 1000n,
      currency: 'IRR',
      appliedAt: settledAt,
      businessLine: 'PARTS',
      outcome: 'RULE_APPLIED',
    };
    const transaction = Object.assign(setup.row, {
      status: 'SETTLED',
      settledAt,
      settlement,
      commission,
      businessLine: 'PARTS',
      ...money,
    });
    const journal = {
      id: settlement.journalId,
      organizationId: payer,
      transactionId: id,
      journalType: 'SETTLEMENT',
      postedBy: settledBy,
      postedAt: settledAt,
      reversesId: null,
      entries: [
        {
          direction: 'DEBIT',
          organizationId: payer,
          amountMinor: 1000n,
          currency: 'IRR',
          account: {
            purpose: 'ESCROW',
            accountType: 'LIABILITY',
            organizationId: payer,
            currency: 'IRR',
          },
        },
        {
          direction: 'CREDIT',
          organizationId: payee,
          amountMinor: 900n,
          currency: 'IRR',
          account: {
            purpose: 'WALLET',
            accountType: 'LIABILITY',
            organizationId: payee,
            currency: 'IRR',
          },
        },
        {
          direction: 'CREDIT',
          organizationId: 'ORG-PLATFORM',
          amountMinor: 100n,
          currency: 'IRR',
          account: {
            purpose: 'COMMISSION_REVENUE',
            accountType: 'REVENUE',
            organizationId: 'ORG-PLATFORM',
            currency: 'IRR',
          },
        },
      ],
    };
    setup.journal.findFirst.mockResolvedValue(journal);
    const placement = {
      id: 'JRN_HELD',
      organizationId: payer,
      transactionId: id,
      journalType: 'FUNDS_HELD',
      reversesId: null,
      reversedBy: null,
      _count: { entries: 2 },
    };
    const escrow = journal.entries[0]!;
    const funding = [
      { ...escrow, journal: placement, account: { ...escrow.account, purpose: 'WALLET' } },
      { ...escrow, journal: placement, direction: 'CREDIT', account: { ...escrow.account } },
    ];
    setup.ledgerEntry.findMany.mockResolvedValue(funding);
    const release = {
      ...setup.hold,
      wallet: setup.wallet,
      status: 'RELEASED',
      placedJournalId: placement.id,
      resolvedJournalId: journal.id,
      amountMinor: money.grossAmountMinor,
      currency: money.currency,
    };
    setup.walletHold.findMany.mockResolvedValue([release]);
    const body = {
      transactionId: id,
      settlementId: settlement.id,
      journalId: journal.id,
      grossAmountMinor: '1000',
      commissionAmountMinor: '100',
      netAmountMinor: '900',
      currency: 'IRR',
      commissionRuleMatched: true,
      commissionOutcome: 'RULE_APPLIED',
      businessLine: 'PARTS',
      settledAt: settledAt.toISOString(),
    };
    const replay = (value: unknown = body, status = 201, token?: string) => {
      setup.claim.mockResolvedValue({ kind: 'REPLAY', status, body: value, receipt: token });
      return runWithContext(saga, setup.settle);
    };
    return {
      setup,
      transaction,
      settlement,
      commission,
      journal,
      release,
      placement,
      funding,
      body,
      replay,
    };
  }

  it.each([
    { placedJournalId: null },
    { placedJournalId: 'JRN_1' },
    { organizationId: payee },
    { reference: 'TX_OTHER' },
    { referenceType: 'OTHER' },
    { walletId: 'WAL_OTHER' },
    { wallet: { id: 'WAL_1', organizationId: payee, currency: 'IRR' } },
    { wallet: { id: 'WAL_1', organizationId: payer, currency: 'USD' } },
  ])('refuses an unbound release before looking up funding %p', async (patch) => {
    const { setup, release, replay } = receipt();
    Object.assign(release, patch);
    await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(setup.ledgerEntry.findMany).not.toHaveBeenCalled();
    setup.expectNoEffects();
  });

  it.each([
    { id: 'JRN_OTHER' },
    { transactionId: 'TX_OTHER' },
    { organizationId: payee },
    { journalType: 'SETTLEMENT' },
    { reversesId: 'JRN_OTHER' },
    { reversedBy: { id: 'JRN_VOID' } },
    { _count: { entries: 3 } },
  ])('refuses substituted or voided original funding %p', async (patch) => {
    const { setup, placement, replay } = receipt();
    Object.assign(placement, patch);
    await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    setup.expectNoEffects();
  });

  it.each([
    ['missing journal', []],
    ['missing debit', [1]],
    ['missing credit', [0]],
    ['duplicate debit', [0, 0]],
    ['extra credit', [0, 1, 1]],
  ] as const)('rejects incomplete original funding (%s)', async (_label, indices) => {
    const { setup, funding, replay } = receipt();
    setup.ledgerEntry.findMany.mockResolvedValue(indices.map((index) => funding[index]));
    await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    setup.expectNoEffects();
  });

  describe.each([0, 1])('original funding leg %i', (index) => {
    it.each([
      { direction: index === 0 ? 'CREDIT' : 'DEBIT' },
      { amountMinor: 999n },
      { currency: 'USD' },
      { organizationId: payee },
      { account: { purpose: 'COMMISSION_REVENUE' } },
      { account: { accountType: 'ASSET' } },
      { account: { currency: 'USD' } },
      { account: { organizationId: payee } },
    ])('refuses a mismatch %p without another payout', async (patch) => {
      const { setup, funding, replay } = receipt();
      const entry = funding[index]!;
      if ('account' in patch) Object.assign(entry.account, patch.account);
      else Object.assign(entry, patch);
      await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      setup.expectNoEffects();
    });
  });

  it('withholds a retained receipt when its business line is disabled', async () => {
    const { setup, transaction, commission, body, replay } = receipt();
    const stored = await runWithContext(saga, () => setup.service.get(id));
    const disabled = { businessLine: 'PROCUREMENT' };
    Object.assign(transaction, disabled);
    Object.assign(commission, disabled);
    await expect(replay({ ...body, ...disabled })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      setup.settlements.replayEvidence(id, Object.assign(stored, disabled)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(setup.journal.findFirst).not.toHaveBeenCalled();
    setup.expectNoEffects();
  });

  describe.each(['SETTLED', 'PARTIALLY_REVERSED', 'REVERSED'])('debit proof in %s', (status) => {
    it('rejects a wallet debit when the journal released escrow', async () => {
      const { setup, transaction, journal, replay } = receipt();
      transaction.status = status;
      journal.entries[0]!.account.purpose = 'WALLET';
      await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      setup.expectNoEffects();
    });

    it('replays a direct wallet debit and rejects an escrow substitution', async () => {
      const { setup, transaction, journal, replay, body } = receipt();
      transaction.status = status;
      transaction.fundsHeld = false;
      setup.walletHold.findMany.mockResolvedValue([]);
      journal.entries[0]!.account.purpose = 'WALLET';
      await expect(replay()).resolves.toStrictEqual(body);
      journal.entries[0]!.account.purpose = 'ESCROW';
      await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(setup.ledgerEntry.findMany).not.toHaveBeenCalled();
      setup.expectNoEffects();
      expect(setup.grantFor).not.toHaveBeenCalled();
      expect(setup.release).not.toHaveBeenCalled();
    });
  });

  it.each([{}, { amountMinor: 999n }, { currency: 'USD' }])(
    'requires a direct debit when another journal owns the release %p',
    async (patch) => {
      const { setup, release, replay, journal, body } = receipt();
      Object.assign(release, patch, { resolvedJournalId: 'JRN_2' });
      await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      journal.entries[0]!.account.purpose = 'WALLET';
      await expect(replay()).resolves.toStrictEqual(body);
      setup.expectNoEffects();
    },
  );

  describe.each(['WALLET', 'ESCROW'])('same-journal hold evidence for %s', (purpose) => {
    it.each([{ amountMinor: 999n }, { currency: 'USD' }, { status: 'REFUNDED' }])(
      'refuses a resolution with conflicting terms or status %p',
      async (patch) => {
        const { setup, release, replay, journal } = receipt();
        journal.entries[0]!.account.purpose = purpose;
        Object.assign(release, patch);
        await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
        setup.expectNoEffects();
      },
    );

    it.each([{}, { amountMinor: 999n }, { currency: 'USD' }])(
      'refuses a second resolution even alongside an exact release %p',
      async (patch) => {
        const { setup, release, replay, journal } = receipt();
        journal.entries[0]!.account.purpose = purpose;
        setup.walletHold.findMany.mockResolvedValue([release, { ...release, ...patch }]);
        await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
        setup.expectNoEffects();
      },
    );
  });

  it.each(['WALLET', 'ESCROW'])(
    'rejects an active payer hold even with a valid %s debit',
    async (purpose) => {
      const { setup, journal, release, replay, transaction } = receipt();
      transaction.fundsHeld = purpose === 'ESCROW';
      journal.entries[0]!.account.purpose = purpose;
      const active = { ...release, status: 'ACTIVE', resolvedJournalId: null };
      setup.walletHold.findMany.mockResolvedValue(
        transaction.fundsHeld ? [release, active] : [active],
      );
      await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      setup.expectNoEffects();
    },
  );

  it.each([true, false])(
    'distinguishes a zero rate from no matching rule (matched=%s)',
    async (matched) => {
      const { setup, transaction, settlement, commission, journal, replay, body } = receipt();
      const amounts = { commissionAmountMinor: 0n, netAmountMinor: 1000n };
      Object.assign(transaction, amounts, { businessLine: null });
      Object.assign(settlement, amounts);
      const outcome = matched ? 'RULE_APPLIED' : 'NO_ACTIVE_RULE';
      Object.assign(commission, {
        amountMinor: 0n,
        businessLine: null,
        outcome,
        ruleId: matched ? 'RULE_1' : null,
      });
      journal.entries.pop();
      journal.entries[1]!.amountMinor = 1000n;
      const expected = {
        ...body,
        businessLine: null,
        commissionRuleMatched: matched,
        commissionOutcome: outcome,
        commissionAmountMinor: '0',
        netAmountMinor: '1000',
      };
      await expect(replay(expected)).resolves.toStrictEqual(expected);
      setup.expectNoEffects();
    },
  );

  it('rejects another transaction and inflated proceeds on a legacy key', async () => {
    const { setup, body, replay } = receipt();
    await expect(
      replay({ ...body, transactionId: 'TX_2', netAmountMinor: '999999', privateField: 'hidden' }),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    setup.expectNoEffects();
  });

  it('projects only the original public fields for a legacy key after reversal', async () => {
    const { setup, transaction, body, replay } = receipt();
    transaction.status = 'REVERSED';
    await expect(replay({ ...body, privateField: 'hidden' })).resolves.toStrictEqual(body);
    expect(setup.repository.findByIdForParty).toHaveBeenCalledTimes(2);
    expect(setup.repository.lockForUpdate).not.toHaveBeenCalled();
    expect(setup.grantFor).not.toHaveBeenCalled();
    expect(setup.release).not.toHaveBeenCalled();
    setup.expectNoEffects();
  });

  it.each([
    { settlementId: 'SET_2' },
    { journalId: 'JRN_2' },
    { transactionId: 'TX_2' },
    { grossAmountMinor: '1001' },
    { commissionAmountMinor: '0' },
    { netAmountMinor: '999999' },
    { netAmountMinor: 900 },
    { currency: 'USD' },
    { commissionOutcome: 'NO_ACTIVE_RULE' },
    { commissionRuleMatched: false },
    { businessLine: null },
    { settledAt: '2031-01-02T03:04:05.000Z' },
  ])('refuses legacy field substitution %j', async (patch) => {
    const { setup, body, replay } = receipt();
    await expect(replay({ ...body, ...patch })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    setup.expectNoEffects();
  });

  it('rejects an incomplete legacy answer or wrong status', async () => {
    const { setup, body, replay } = receipt();
    await expect(replay({ transactionId: id })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await expect(replay(body, 200)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    setup.expectNoEffects();
  });

  it.each([
    ['transaction', { status: 'HELD' }],
    ['transaction', { settlement: null }],
    ['transaction', { commission: null }],
    ['transaction', { netAmountMinor: 901n }],
    ['settlement', { organizationId: 'ORG-OTHER' }],
    ['settlement', { actingOrganizationId: 'ORG-OTHER' }],
    ['settlement', { transactionId: 'TX_2' }],
    ['settlement', { payeeOrganizationId: 'ORG-OTHER' }],
    ['commission', { journalId: 'JRN_2' }],
    ['commission', { ruleId: null }],
    ['commission', { amountMinor: 101n }],
    ['journal', { transactionId: 'TX_2' }],
    ['journal', { organizationId: 'ORG-OTHER' }],
    ['journal', { journalType: 'REVERSAL' }],
    ['journal', { postedBy: 'USR_2' }],
    ['journal', { entries: [] }],
  ] as const)('rejects inconsistent %s evidence %#', async (part, patch) => {
    const evidence = receipt();
    Object.assign(evidence[part], patch);
    await expect(evidence.replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    evidence.setup.expectNoEffects();
  });

  it('replays a delegated settlement only under renewed authority for the payer', async () => {
    const { setup, settlement, journal, body } = receipt();
    setup.hierarchy.withinVersion.mockResolvedValue({ hierarchyVersion: 1 });
    setup.claim.mockResolvedValue({ kind: 'REPLAY', status: 201, body });
    settlement.actingOrganizationId = union.organizationId;
    settlement.settledBy = journal.postedBy = union.userId;
    await expect(runWithContext(union, setup.settle)).resolves.toStrictEqual(body);
    expect(setup.hierarchy.withinVersion).toHaveBeenCalledTimes(2);
    expect(setup.walletHold.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: payer,
          wallet: { organizationId: payer },
          reference: id,
          referenceType: 'TRANSACTION',
          OR: [{ status: 'ACTIVE' }, { resolvedJournalId: journal.id }],
        }),
      }),
    );
    expect(setup.journal.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ organizationId: payer }) }),
    );
    setup.expectNoEffects();
  });

  it('requires the original actor for legacy keys and verifies the payer journal and proceeds', async () => {
    const { setup, journal, replay, settlement } = receipt();
    setup.journal.findFirst.mockResolvedValueOnce(null);
    await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(setup.journal.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: journal.id,
          organizationId: payer,
          transactionId: id,
        }),
      }),
    );
    journal.entries[1]!.organizationId = 'ORG-OTHER';
    await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    journal.entries[1]!.organizationId = payee;
    settlement.settledBy = journal.postedBy = 'USR_2';
    await expect(replay()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    setup.expectNoEffects();
  });

  function freshSettlement() {
    const fixture = receipt();
    const { setup, transaction, journal, commission } = fixture;
    const { wallets, walletRepository, ledger, commissions, claim, tx } = setup;
    const recipient = { id: 'WAL_2', organizationId: payee };
    wallets.resolveCounterpartyWallet.mockResolvedValue(recipient);
    walletRepository.lock.mockResolvedValue([setup.wallet, recipient]);
    tx.$queryRaw.mockResolvedValue([{ funded: true }]);
    commissions.chargeFor.mockResolvedValue({
      matched: true,
      outcome: 'RULE_APPLIED',
      amountMinor: 100n,
      ruleId: commission.ruleId,
    });
    ledger.resolveAccount.mockImplementation((_tx, purpose, org) => ({
      id: purpose,
      organizationId: ledger.ownerOf(purpose, org),
    }));
    // Uncommitted postings are visible only through the transaction client.
    tx.walletHold.findMany.mockResolvedValue([fixture.release]);
    tx.ledgerEntry.findMany.mockResolvedValue(fixture.funding);
    ledger.post.mockImplementation((_tx, draft: { postedAt: Date }, postedBy: string) => {
      tx.journal.findFirst.mockResolvedValue({ ...journal, postedBy, postedAt: draft.postedAt });
      return { id: journal.id };
    });
    tx.settlement.create.mockImplementation(({ data }: { data: SettlementRow }) => ({
      ...data,
      settledAt: new Date(data.settledAt),
    }));
    setup.repository.transition.mockImplementation(
      (
        _tx,
        _id,
        _from,
        status,
        fields: Pick<SettlementRow, 'settledAt' | 'netAmountMinor' | 'commissionAmountMinor'>,
      ) => {
        tx.transaction.findFirst.mockResolvedValue({
          ...transaction,
          status,
          ...fields,
          commission: { ...commission, appliedAt: fields.settledAt },
        });
        return 1;
      },
    );
    claim.mockResolvedValueOnce({ kind: 'PROCEED', token: 'claim-token' });
    Object.assign(transaction, {
      status: 'PENDING_SETTLEMENT',
      settlementAuthorised: true,
      settlementBarred: false,
      settlement: null,
      commission: null,
      settledAt: null,
    });
    return fixture;
  }

  function settlementWithoutPayerHold() {
    const fixture = freshSettlement();
    const { setup, transaction } = fixture;
    Object.assign(setup.wallet, {
      status: 'ACTIVE',
      availableBalanceMinor: 2n * transaction.grossAmountMinor,
      pendingBalanceMinor: 0n,
    });
    setup.walletRepository.findActiveHold.mockResolvedValue(null);
    setup.tx.walletHold.findMany.mockResolvedValue([]);
    fixture.journal.entries[0]!.account.purpose = 'WALLET';
    return fixture;
  }

  it('refuses missing payer escrow even with enough spendable funds', async () => {
    const { setup } = settlementWithoutPayerHold();
    const { tx, walletRepository } = setup;
    await expect(runWithContext(saga, setup.settle)).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
      message: 'The held funds are not on this transaction’s wallet',
    });
    expect(walletRepository.findActiveHold).toHaveBeenCalledWith(tx, {
      walletId: setup.wallet.id,
      organizationId: payer,
      reference: id,
      referenceType: 'TRANSACTION',
    });
    expectNoSettlementEffects(setup);
  });

  it.each([
    { evidence: 'missing', rows: [], fundsHeld: true },
    { evidence: 'negative', rows: [{ funded: false }], fundsHeld: true },
    { evidence: 'null', rows: [{ funded: null }], fundsHeld: true },
    { evidence: 'malformed', rows: [{ funded: 'true' }], fundsHeld: true },
    { evidence: 'negative', rows: [{ funded: false }], fundsHeld: false },
  ])(
    'refuses a matched hold with $evidence funding evidence (fundsHeld=$fundsHeld)',
    async ({ rows, fundsHeld }) => {
      const { setup, transaction } = freshSettlement();
      const { tx, walletRepository, hold } = setup;
      transaction.fundsHeld = fundsHeld;
      tx.$queryRaw.mockResolvedValueOnce(rows);
      await expect(runWithContext(saga, setup.settle)).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        message: HOLD_NOT_FUNDED,
        internalContext: { holdId: hold.id },
      });
      expect(walletRepository.isHoldFunded).toHaveBeenCalledWith(tx, hold.id);
      expectNoSettlementEffects(setup);
    },
  );

  it('stops before any settlement effect if the funding query fails', async () => {
    const { setup } = freshSettlement();
    const failure = new Error('Funding query unavailable');
    setup.tx.$queryRaw.mockRejectedValueOnce(failure);
    await expect(runWithContext(saga, setup.settle)).rejects.toBe(failure);
    expectNoSettlementEffects(setup);
  });

  it('checks authority before funding even when only the active hold identifies escrow', async () => {
    const { setup, transaction } = freshSettlement();
    Object.assign(transaction, { fundsHeld: false, settlementAuthorised: false });
    await expect(runWithContext(saga, setup.settle)).rejects.toMatchObject({
      code: 'INVALID_STATE_TRANSITION',
    });
    expect(setup.walletRepository.isHoldFunded).not.toHaveBeenCalled();
    expectNoSettlementEffects(setup);
  });

  it.each([true, false])(
    'rejects equal amounts in different escrow currencies then settles once on retry (fundsHeld=%s)',
    async (fundsHeld) => {
      const { setup, transaction, journal, settlement, commission, replay } = freshSettlement();
      const { walletRepository, wallets, ledger, commissions, tx, repository } = setup;
      transaction.fundsHeld = fundsHeld;
      expect(setup.hold.amountMinor).toBe(transaction.grossAmountMinor);
      expect(setup.hold.currency).toBe(transaction.currency);
      walletRepository.findActiveHold.mockResolvedValueOnce({ ...setup.hold, currency: 'USD' });
      await expect(runWithContext(saga, setup.settle)).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        message: 'The held currency does not match the transaction currency',
      });
      expect(walletRepository.isHoldFunded).not.toHaveBeenCalled();
      expectNoSettlementEffects(setup);

      // The same key can be claimed again once the lookup returns matching escrow.
      setup.claim.mockResolvedValueOnce({ kind: 'PROCEED', token: 'retry-token' });
      const result = await runWithContext(saga, setup.settle);
      const { responseBody, claimToken } = tx.idempotencyKey.updateMany.mock.calls[0]![0].data;
      Object.assign(settlement, tx.settlement.create.mock.calls[0]![0].data);
      journal.postedAt = commission.appliedAt = settlement.settledAt;
      Object.assign(transaction, {
        status: 'SETTLED',
        settlement,
        commission,
        settledAt: settlement.settledAt,
      });
      await expect(replay(responseBody, 201, claimToken)).resolves.toStrictEqual(result);
      const { history, settlements } = setup;
      history.settlement.findFirst.mockResolvedValue(settlement);
      history.settlement.findMany.mockResolvedValue([settlement]);
      history.transaction.findFirst.mockResolvedValue(transaction);
      history.transaction.findMany.mockResolvedValue([transaction]);
      setup.journal.findMany.mockResolvedValue([journal]);
      await expect(
        runWithContext(admin(payee), () => settlements.get(payee, settlement.id)),
      ).resolves.toStrictEqual(settlement);
      for (const [party, incoming] of [
        [payer, false],
        [payee, true],
      ] as const) {
        await expect(
          runWithContext(admin(party), () => settlements.list(party, { incoming, limit: 1 })),
        ).resolves.toStrictEqual([settlement]);
      }
      expect(setup.ledgerEntry.findMany).toHaveBeenCalledTimes(4);
      expect(ledger.post.mock.calls[0]![1].entries).toEqual(
        journal.entries.map(({ account, ...entry }) => ({ ...entry, accountId: account.purpose })),
      );
      expect(walletRepository.recomputeFromLedger).toHaveBeenCalledTimes(2);
      for (const effect of [
        walletRepository.isHoldFunded,
        commissions.chargeFor,
        commissions.record,
        wallets.markHoldReleased,
        ledger.post,
        ledger.enqueue,
        tx.settlement.create,
        repository.transition,
        tx.idempotencyKey.updateMany,
        setup.release,
      ])
        expect(effect).toHaveBeenCalledTimes(1);
    },
  );

  function expectNoSettlementEffects(setup: ReturnType<typeof freshSettlement>['setup']): void {
    const { tx, walletRepository, wallets, ledger, commissions, repository } = setup;
    for (const effect of [
      commissions.chargeFor,
      commissions.record,
      ledger.resolveAccount,
      ledger.post,
      ledger.enqueue,
      wallets.markHoldReleased,
      walletRepository.recomputeFromLedger,
      tx.settlement.create,
      repository.transition,
      tx.transaction.updateMany,
      tx.idempotencyKey.updateMany,
    ])
      expect(effect).not.toHaveBeenCalled();
    expect(setup.release).toHaveBeenCalledTimes(1);
  }

  it.each([{ settlementAuthorised: false }, { settlementBarred: true }])(
    'checks settlement authority before reporting missing escrow for %j',
    async (authority) => {
      const { setup, transaction } = settlementWithoutPayerHold();
      Object.assign(transaction, authority);
      await expect(runWithContext(saga, setup.settle)).rejects.toMatchObject({
        code: 'INVALID_STATE_TRANSITION',
      });
      expect(setup.ledger.post).not.toHaveBeenCalled();
      expect(setup.ledger.enqueue).not.toHaveBeenCalled();
      expect(setup.release).toHaveBeenCalledTimes(1);
    },
  );

  it('debits spendable funds for an obligation that was never held', async () => {
    const { setup, transaction } = settlementWithoutPayerHold();
    transaction.fundsHeld = false;
    await runWithContext(saga, setup.settle);
    expect(setup.walletRepository.isHoldFunded).not.toHaveBeenCalled();
    expect(setup.ledger.post).toHaveBeenCalledTimes(1);
    expect(setup.ledger.post.mock.calls[0]![1].entries[0]).toMatchObject({
      accountId: 'WALLET',
      organizationId: payer,
      direction: 'DEBIT',
      amountMinor: transaction.grossAmountMinor,
    });
    expect(setup.wallets.markHoldReleased).not.toHaveBeenCalled();
  });

  it('checks funding under lock and settles with one escrow debit and one release', async () => {
    const { setup, transaction, journal } = freshSettlement();
    const { ledger, wallets, tx, hold, walletRepository, repository } = setup;
    const { lock, isHoldFunded } = walletRepository;
    await runWithContext(saga, setup.settle);
    expect(repository.lockForUpdate).toHaveBeenCalledWith(tx, id);
    expect(lock).toHaveBeenCalledWith(tx, [hold.walletId, 'WAL_2']);
    expect(isHoldFunded).toHaveBeenCalledTimes(1);
    expect(isHoldFunded).toHaveBeenCalledWith(tx, hold.id);
    expect(repository.lockForUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      lock.mock.invocationCallOrder[0]!,
    );
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(
      isHoldFunded.mock.invocationCallOrder[0]!,
    );
    expect(isHoldFunded.mock.invocationCallOrder[0]).toBeLessThan(
      ledger.post.mock.invocationCallOrder[0]!,
    );
    expect(ledger.post).toHaveBeenCalledTimes(1);
    expect(ledger.post.mock.calls[0]![1].entries[0]).toMatchObject({
      accountId: 'ESCROW',
      organizationId: payer,
      direction: 'DEBIT',
      amountMinor: transaction.grossAmountMinor,
    });
    expect(wallets.markHoldReleased).toHaveBeenCalledTimes(1);
    expect(wallets.markHoldReleased).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        hold: expect.objectContaining({ id: hold.id, walletId: hold.walletId, reference: id }),
        settlementJournalId: journal.id,
        transactionId: id,
      }),
    );
    expect(tx.settlement.create).toHaveBeenCalledTimes(1);
    expect(tx.transaction.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id,
          organizationId: payer,
          counterpartyOrganizationId: payee,
        }),
      }),
    );
    expect(tx.journal.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: journal.id,
          organizationId: payer,
          transactionId: id,
          journalType: 'SETTLEMENT',
        }),
      }),
    );
    expect(tx.ledgerEntry.findMany).toHaveBeenCalledTimes(1);
    expect(setup.journal.findFirst).not.toHaveBeenCalled();
    expect(ledger.enqueue).toHaveBeenCalledTimes(1);
  });

  it.each<[string, (fixture: ReturnType<typeof freshSettlement>) => void]>([
    [
      'balanced but misallocated credits',
      ({ journal }) => {
        journal.entries[1]!.amountMinor -= 1n;
        journal.entries[2]!.amountMinor += 1n;
      },
    ],
    [
      'foreign payee account',
      ({ journal }) => {
        journal.entries[1]!.account.organizationId = 'ORG-OTHER';
      },
    ],
    [
      'different commission rule',
      ({ commission }) => {
        commission.ruleId = 'RULE_OTHER';
      },
    ],
    [
      'substituted release',
      ({ release }) => {
        release.id = 'HOLD_OTHER';
      },
    ],
    [
      'missing funding legs',
      ({ setup }) => {
        setup.tx.ledgerEntry.findMany.mockResolvedValue([]);
      },
    ],
    [
      'missing settled transaction',
      ({ setup }) => {
        setup.tx.transaction.findFirst.mockResolvedValueOnce(null);
      },
    ],
  ])('refuses inconsistent first-write evidence (%s) before completion', async (_, corrupt) => {
    const fixture = freshSettlement();
    const { setup } = fixture;
    corrupt(fixture);
    await expect(runWithContext(saga, setup.settle)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(setup.wallets.markHoldReleased).toHaveBeenCalledTimes(1);
    expect(setup.repository.transition).toHaveBeenCalledTimes(1);
    expect(setup.ledger.enqueue).not.toHaveBeenCalled();
    expect(setup.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(setup.release).toHaveBeenCalledTimes(1);
  });

  it('refuses a different transaction under lock before posting', async () => {
    const { setup } = freshSettlement();
    setup.repository.lockForUpdate.mockResolvedValueOnce({ ...setup.row, id: 'TX_2' });
    await expect(runWithContext(saga, setup.settle)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(setup.repository.lockForUpdate).toHaveBeenCalledWith(setup.tx, id);
    setup.expectNoEffects();
  });

  it.each([
    ['missing row', null],
    ['id', { id: 'STL_OTHER' }],
    ['transaction', { transactionId: 'TX_2' }],
    ['journal', { journalId: 'JRN_2' }],
    ['owner', { organizationId: 'ORG-OTHER' }],
    ['payer', { payerOrganizationId: payee }],
    ['payee', { payeeOrganizationId: payer }],
    ['acting organization', { actingOrganizationId: 'ORG-OTHER' }],
    ['legacy acting organization', { actingOrganizationId: null }],
    ['actor', { settledBy: 'USR_OTHER' }],
    ['currency', { currency: 'USD' }],
    ['gross', { grossAmountMinor: 1001n }],
    ['commission', { commissionAmountMinor: 101n }],
    ['net', { netAmountMinor: 899n }],
    ['balanced but repriced', { commissionAmountMinor: 101n, netAmountMinor: 899n }],
    ['missing timestamp', { settledAt: null }],
    ['malformed timestamp', { settledAt: 'invalid' }],
    ['invalid date', { settledAt: new Date(NaN) }],
  ] as const)(
    'rejects inconsistent settlement creation (%s) before completion',
    async (_, patch) => {
      const { setup } = freshSettlement();
      const { tx, repository, ledger, grantFor } = setup;
      tx.settlement.create.mockImplementationOnce(({ data }: { data: SettlementRow }) =>
        patch === null ? null : { ...data, ...patch },
      );
      await expect(runWithContext(saga, setup.settle)).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Inconsistent settlement evidence',
      });
      expect(tx.settlement.create).toHaveBeenCalledTimes(1);
      expect(repository.transition).not.toHaveBeenCalled();
      expect(ledger.enqueue).not.toHaveBeenCalled();
      expect(tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(grantFor).not.toHaveBeenCalled();
      expect(setup.release).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects a timestamp changed in place by one millisecond', async () => {
    const { setup } = freshSettlement();
    setup.tx.settlement.create.mockImplementationOnce(({ data }: { data: SettlementRow }) => {
      data.settledAt.setTime(data.settledAt.getTime() + 1);
      return data;
    });
    await expect(runWithContext(saga, setup.settle)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(setup.repository.transition).not.toHaveBeenCalled();
    expect(setup.ledger.enqueue).not.toHaveBeenCalled();
  });

  it('records delegated authority separately from the payer on creation', async () => {
    const { setup } = freshSettlement();
    setup.hierarchy.withinVersion.mockResolvedValue({ hierarchyVersion: 1 });
    await runWithContext(union, setup.settle);
    expect(setup.tx.settlement.create.mock.calls[0]![0].data).toMatchObject({
      organizationId: payer,
      payerOrganizationId: payer,
      payeeOrganizationId: payee,
      actingOrganizationId: union.organizationId,
      settledBy: union.userId,
    });
    expect(setup.repository.transition).toHaveBeenCalledTimes(1);
    expect(setup.ledger.enqueue).toHaveBeenCalledTimes(1);
  });

  it('binds a fresh response and retries without another journal or reward', async () => {
    const { setup, transaction, journal, settlement, commission, replay } = freshSettlement();
    const { tx, ledger } = setup;
    const first = await runWithContext(saga, setup.settle);
    const { responseBody, claimToken } = tx.idempotencyKey.updateMany.mock.calls[0]![0].data;
    expect(claimToken).toMatch(/^claim-token:/);
    Object.assign(settlement, tx.settlement.create.mock.calls[0]![0].data);
    journal.postedAt = commission.appliedAt = settlement.settledAt;
    Object.assign(transaction, {
      status: 'PARTIALLY_REVERSED',
      settlement,
      commission,
      settledAt: settlement.settledAt,
    });
    await expect(replay(responseBody, 201, claimToken)).resolves.toStrictEqual(first);
    await expect(
      replay({ ...responseBody, privateField: 'hidden' }, 201, claimToken),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    journal.entries[1]!.account.organizationId = 'ORG-OTHER';
    await expect(replay(responseBody, 201, claimToken)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    journal.entries[1]!.account.organizationId = payee;
    journal.entries[0]!.amountMinor = 999n;
    await expect(replay(responseBody, 201, claimToken)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(ledger.post).toHaveBeenCalledTimes(1);
    expect(tx.settlement.create).toHaveBeenCalledTimes(1);
    expect(setup.repository.transition).toHaveBeenCalledTimes(1);
    expect(ledger.enqueue).toHaveBeenCalledTimes(1);
    expect(ledger.enqueue).toHaveBeenCalledWith(tx, {
      eventName: 'SETTLEMENT_COMPLETED',
      aggregateId: settlement.id,
      organizationId: payer,
      payload: {
        settlementId: settlement.id,
        transactionId: id,
        organizationId: payer,
        payerOrganizationId: payer,
        payeeOrganizationId: payee,
        journalId: journal.id,
        grossAmountMinor: '1000',
        commissionAmountMinor: '100',
        netAmountMinor: '900',
        currency: 'IRR',
        settledAt: settlement.settledAt.toISOString(),
      },
    });
    expect(setup.grantFor).toHaveBeenCalledTimes(1);
    expect(tx.idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(setup.release).not.toHaveBeenCalled();
  });
});

describe('transaction command replay', () => {
  const authorisedAt = new Date('2026-10-10T00:00:00Z');
  const later = new Date('2026-10-11T00:00:00Z');
  const foreign = 'ORG-FOREIGN';
  const gross = 9_007_199_254_740_993n;
  const authority = {
    authorisedAt: authorisedAt.toISOString(),
    service: saga.callerService,
    idempotencyKey: key,
  };

  function confirmation(human = false) {
    const setup = commandFixture(parts, 'retained');
    setup.hold.amountMinor = gross;
    setup.walletHold.findMany.mockResolvedValue([]);
    setup.journal.findFirst.mockResolvedValue(null);
    const row = Object.assign(setup.row, {
      status: 'PENDING_SETTLEMENT',
      heldAt: null,
      fundsHeld: false,
      grossAmountMinor: gross,
      commissionAmountMinor: 0n,
      netAmountMinor: 0n,
      businessLine: null,
      occurredAt: authorisedAt,
      createdAt: authorisedAt,
      createdBy: 'economic-service',
      sourceType: 'ORDER',
      sourceReference: 'ORD_1',
      disputedAt: null,
      disputedBy: null,
      disputeReason: null,
      disputeId: null,
      disputeResolvedAt: null,
      disputeResolvedBy: null,
      disputeResolution: null,
      resolvedDisputeId: null,
      settledAt: null,
      failureReason: null,
      settlementAuthorisedAt: authorisedAt,
      settlementAuthorisedBy: human ? 'USR_1' : 'economic-service',
      settlementAuthorisedService: human ? null : 'marketplace-service',
      settlementAuthorisationKey: human ? null : key,
      commission: null,
      settlement: null,
      legs: [
        { role: 'PAYER', organizationId: payer, amountMinor: gross, currency: 'IRR' },
        { role: 'PAYEE', organizationId: payee, amountMinor: gross, currency: 'IRR' },
      ],
    });
    const body = toTransactionDetailView(row);
    const replay = (stored: unknown, status: number | null = 200) => {
      setup.claim.mockResolvedValue({ kind: 'REPLAY', status, body: stored });
      const caller = human ? { ...admin(payer), userId: 'refreshed-subject' } : saga;
      return runWithContext(caller, () => setup.issue('authorise'));
    };
    function expectReadOnly(fundingHoldId?: string): void {
      expect(setup.repository.findByIdForParty.mock.calls).toEqual([[id], [id]]);
      expect(setup.repository.lockForUpdate).not.toHaveBeenCalled();
      expect(setup.release).not.toHaveBeenCalled();
      setup.expectNoEffects(fundingHoldId);
    }
    return { ...setup, row, body, replay, expectReadOnly };
  }

  function escrowConfirmation(human = false) {
    const setup = confirmation(human);
    Object.assign(setup.row, { heldAt: authorisedAt, fundsHeld: true });
    const originalHold = { ...setup.hold, wallet: setup.wallet };
    setup.walletHold.findMany.mockResolvedValue([originalHold]);
    setup.client.$queryRaw.mockResolvedValue([{ funded: true }]);
    return { ...setup, originalHold };
  }

  it.each([
    ['payer', { organizationId: foreign }],
    ['wallet owner', { wallet: { id: 'WAL_1', organizationId: foreign, currency: 'IRR' } }],
    ['wallet identity', { walletId: 'WAL_2' }],
    ['reference', { reference: 'TX_B' }],
    ['reference type', { referenceType: 'ORDER' }],
    ['amount', { amountMinor: gross - 1n }],
    ['currency', { currency: 'USD' }],
    ['placement', { placedJournalId: null }],
  ] as const)('rejects a different hold %s before reading the ledger', async (_, patch) => {
    const { originalHold, body, replay, expectReadOnly } = escrowConfirmation();
    Object.assign(originalHold, patch);
    const result = replay(body);
    await expect(result).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await expect(result).rejects.not.toThrow(/ORG-FOREIGN|WAL_2|TX_B|9007199254740992/);
    expectReadOnly();
  });

  it.each([0, 2])('rejects %i holds for a previously escrowed authorisation', async (count) => {
    const { walletHold, originalHold, body, replay, expectReadOnly } = escrowConfirmation();
    walletHold.findMany.mockResolvedValue(
      [originalHold, { ...originalHold, id: 'HOLD_2' }].slice(0, count),
    );
    await expect(replay(body)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expectReadOnly();
  });

  it('refuses to treat a surviving deposit as a never-held authorisation', async () => {
    const { journal, body, replay, expectReadOnly } = confirmation();
    journal.findFirst.mockResolvedValue({ id: 'JRN_HELD' });
    await expect(replay(body)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(journal.findFirst).toHaveBeenCalledWith({
      where: { organizationId: payer, transactionId: id, journalType: 'FUNDS_HELD' },
      select: { id: true },
    });
    expectReadOnly();
  });

  it.each([201, 204, null, 409])(
    'rejects a recorded HTTP %s even with the right body',
    async (status) => {
      const { body, replay, expectReadOnly } = confirmation();
      await expect(replay(body, status)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expectReadOnly();
    },
  );

  it.each([200, 201])('keeps a foreign dispute private at HTTP %i', async (status) => {
    const { body, replay, expectReadOnly } = confirmation();
    const corrupt = {
      ...body,
      id: 'TX_B',
      status: 'DISPUTED',
      organizationId: foreign,
      disputeReason: 'private reason',
      audit: 'private history',
    };
    const result = replay(corrupt, status);
    await expect(result).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await expect(result).rejects.not.toThrow(/private|ORG-FOREIGN|TX_B/);
    expectReadOnly();
  });

  it.each([
    { id: 'TX_B' },
    { organizationId: foreign },
    { counterpartyOrganizationId: foreign },
    { status: 'DISPUTED' },
    { disputeReason: 'private' },
    { grossAmountMinor: '9007199254740992' },
    { currency: 'USD' },
    { sourceReference: 'ORD_B' },
    { netAmountMinor: '1' },
    { settlement: { journalId: 'other' } },
    { settlementAuthorisation: null },
    { settlementAuthorisation: { ...authority, authorisedAt: later.toISOString() } },
    { settlementAuthorisation: { ...authority, service: 'contract-service' } },
    { settlementAuthorisation: { ...authority, idempotencyKey: 'other-key' } },
  ])('refuses inconsistent public field %#', async (patch) => {
    const { body, replay, expectReadOnly } = confirmation();
    await expect(replay({ ...body, ...patch })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expectReadOnly();
  });

  it.each([
    { settlementAuthorisedAt: null },
    { settlementAuthorisedBy: null },
    { settlementAuthorisedService: 'contract-service' },
    { settlementAuthorisationKey: 'other-key' },
  ])('requires permanent evidence for this caller and key %#', async (patch) => {
    const { row, body, replay, expectReadOnly, walletHold } = confirmation();
    Object.assign(row, patch);
    await expect(replay(body)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(walletHold.findMany).not.toHaveBeenCalled();
    expectReadOnly();
  });

  it('refuses a foreign leg even if both top-level parties match', async () => {
    const { body, replay, expectReadOnly } = confirmation();
    body.legs[1]!.organizationId = foreign;
    await expect(replay(body)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expectReadOnly();
  });

  it('rechecks visibility before inspecting a corrupt record', async () => {
    const { row, repository, replay, expectReadOnly } = confirmation();
    repository.findByIdForParty.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    await expect(replay(null, 201)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expectReadOnly();
  });

  it.each([null, 'invalid', []])('refuses a malformed HTTP 200 body %#', async (stored) => {
    const { replay, expectReadOnly } = confirmation();
    await expect(replay(stored)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expectReadOnly();
  });

  it('refuses a human confirmation carrying a client key', async () => {
    const { body, replay, expectReadOnly } = confirmation(true);
    const settlementAuthorisation = { ...body.settlementAuthorisation, idempotencyKey: key };
    await expect(replay({ ...body, settlementAuthorisation })).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expectReadOnly();
  });

  const resolvedD1 = {
    disputeId: 'DSP_1',
    resolvedDisputeId: 'DSP_1',
    disputedAt: new Date('2026-10-08T00:00:00Z'),
    disputedBy: 'USR_1',
    disputeReason: 'original',
    disputeResolvedAt: new Date('2026-10-09T00:00:00Z'),
    disputeResolvedBy: 'USR_2',
    disputeResolution: 'resolved',
  };

  it.each([false, true])('verifies a prior resolution with altered reason=%s', async (altered) => {
    const { row, replay, expectReadOnly } = confirmation();
    Object.assign(row, resolvedD1);
    const body = toTransactionDetailView(row);
    const result = replay(altered ? { ...body, disputeReason: 'foreign' } : body);
    if (altered) await expect(result).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    else await expect(result).resolves.toStrictEqual(body);
    expectReadOnly();
  });

  it('rejects a legacy receipt that erased the entire resolved dispute', async () => {
    const { row, body, replay, expectReadOnly } = confirmation();
    Object.assign(row, resolvedD1);
    await expect(replay(body)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expectReadOnly();
  });

  it.each([false, true])(
    'fails closed on unverifiable legacy history after D2, resolved=%s',
    async (resolved) => {
      const { row, body, replay, expectReadOnly } = confirmation();
      Object.assign(
        row,
        resolvedD1,
        { disputeId: 'DSP_2', disputedAt: later },
        resolved && { resolvedDisputeId: 'DSP_2', disputeResolvedAt: later },
      );
      await expect(replay(body)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expectReadOnly();
    },
  );

  function recordingStore({
    tx,
    row,
    repository,
    service,
  }: Pick<ReturnType<typeof confirmation>, 'tx' | 'row' | 'repository' | 'service'>) {
    tx.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) =>
      sql.join('').includes('FOR SHARE') ? [{ id }] : [{ now: authorisedAt }],
    );
    repository.transition.mockImplementation((_tx, _id, _from, status: string, data: object) => {
      Object.assign(row, data, { status });
      return 1;
    });

    // Exercise the real claim, completion and replay path against a single in-memory key.
    const record: Record<string, unknown> = {};
    const idempotencyKey = {
      ...tx.idempotencyKey,
      create: jest.fn(({ data }: { data: object }) => {
        if (record.state) throw Object.assign(new Error('duplicate'), { code: 'P2002' });
        Object.assign(record, data);
      }),
      findUnique: jest.fn(async () => record),
      deleteMany: jest.fn(),
    };
    tx.idempotencyKey.updateMany.mockImplementation(
      ({ where, data }: { where: object; data: object }) => {
        expect(record).toMatchObject(where);
        Object.assign(record, data);
        return { count: 1 };
      },
    );
    const client = {
      idempotencyKey,
      $transaction: async (run: (t: typeof tx) => Promise<unknown>) =>
        run({ ...tx, idempotencyKey }),
    };
    const store = new IdempotencyStore(
      { client } as never,
      { ECONOMIC_IDEMPOTENCY_TTL_HOURS: 24 } as never,
    );
    const controller = new TransactionController(service, store);

    return { controller, record, idempotencyKey };
  }

  function refundEvidence(setup: ReturnType<typeof confirmation>, actor: string) {
    const { currency } = setup.row;
    const hold = {
      ...setup.hold,
      wallet: { ...setup.wallet },
      status: 'REFUNDED',
      resolvedJournalId: 'JRN_REFUND',
      resolvedAt: later,
      resolvedBy: actor,
      resolutionNote: 'requested',
    };
    const entry = { organizationId: payer, currency, amountMinor: gross };
    const account = { organizationId: payer, currency, accountType: 'LIABILITY' };
    const debit = { ...entry, direction: 'DEBIT', account: { ...account, purpose: 'ESCROW' } };
    const credit = { ...entry, direction: 'CREDIT', account: { ...account, purpose: 'WALLET' } };
    const journal = {
      id: hold.resolvedJournalId,
      organizationId: payer,
      transactionId: id,
      journalType: 'FUNDS_REFUNDED',
      postedAt: later,
      postedBy: actor,
      reversesId: null,
      reversedBy: null,
      entries: [credit, debit],
    };
    setup.walletHold.findMany.mockResolvedValue([hold]);
    setup.journal.findMany.mockResolvedValue([journal]);
    setup.client.$queryRaw.mockResolvedValue([{ funded: true }]);
    return { hold, journal, debit, credit };
  }

  it('refunds the exact locked gross once across payee replays, even above the safe integer range', async () => {
    const setup = confirmation(true);
    const { row, hold, ledger, tx } = setup;
    Object.assign(row, {
      status: 'HELD',
      heldAt: authorisedAt,
      fundsHeld: true,
      settlementAuthorisedAt: null,
      settlementAuthorisedBy: null,
      settlementAuthorisationKey: null,
    });
    const wallet = useRefundWallet(setup);
    ledger.resolveAccount.mockImplementation((_tx, purpose: AccountPurpose) => ({
      id: purpose,
      organizationId: payer,
    }));
    ledger.post.mockResolvedValue({ id: 'JRN_REFUND' });
    const { controller, idempotencyKey } = recordingStore(setup);
    const issue = () =>
      runWithContext({ ...admin(payee), issuer: 'issuer', subject: 'subject' }, () =>
        controller.refund(id, key, { reason: 'requested' }),
      );
    const receipt = await issue();
    expect(receipt.status).toBe('REFUNDED');
    refundEvidence(setup, admin(payee).userId);
    await expect(issue()).resolves.toStrictEqual(receipt);
    expect(setup.walletRepository.isHoldFunded.mock.calls).toEqual([[setup.client, hold.id]]);

    // The same key must not serve the receipt once the original deposit is unproven.
    setup.client.$queryRaw.mockResolvedValueOnce([{ funded: false }]);
    await expect(issue()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(setup.walletRepository.isHoldFunded).toHaveBeenNthCalledWith(2, setup.client, hold.id);
    expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
    expect(setup.walletHold.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: payer,
          wallet: { organizationId: payer },
          reference: id,
          referenceType: 'TRANSACTION',
        },
      }),
    );
    expect(setup.journal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: payer, transactionId: id, journalType: 'FUNDS_REFUNDED' },
      }),
    );
    expect(ledger.post).toHaveBeenCalledTimes(1);
    const entry = { organizationId: payer, amountMinor: gross, currency: row.currency };
    expect(ledger.post).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        organizationId: payer,
        transactionId: id,
        journalType: 'FUNDS_REFUNDED',
        entries: [
          { ...entry, accountId: 'ESCROW', direction: 'DEBIT' },
          { ...entry, accountId: 'WALLET', direction: 'CREDIT' },
        ],
      }),
      admin(payee).userId,
    );
    expect(wallet.resolveHold).toHaveBeenCalledTimes(1);
    expect(wallet.resolveHold).toHaveBeenCalledWith(
      tx,
      hold,
      expect.objectContaining({ status: 'REFUNDED', resolvedJournalId: 'JRN_REFUND' }),
    );
    expect(wallet.recomputeFromLedger).toHaveBeenCalledTimes(1);
    expect(setup.repository.transition).toHaveBeenCalledTimes(1);
    expect(ledger.enqueue).toHaveBeenCalledTimes(2);
  });

  const noAuthority = {
    settlementAuthorisedAt: null,
    settlementAuthorisedBy: null,
    settlementAuthorisedService: null,
    settlementAuthorisationKey: null,
  };
  function terminalReplay(command: 'refund' | 'cancel', heldAt: Date | null = null) {
    const setup = confirmation();
    const { row } = setup;
    const refund = command === 'refund';
    if (!refund) setup.tx.$queryRaw.mockResolvedValue([{ id }]);
    Object.assign(row, {
      status: refund ? 'REFUNDED' : 'CANCELLED',
      heldAt,
      fundsHeld: false,
      failureReason: 'requested',
      refundedAt: refund ? later : null,
      refundedBy: refund ? 'economic-service' : null,
      cancelledAt: refund ? null : later,
      cancelledBy: refund ? null : 'economic-service',
      ...(!refund && noAuthority),
    });
    setup.walletHold.findMany.mockResolvedValue([]);
    setup.journal.findMany.mockResolvedValue([]);
    const replay = (body: unknown, status: number | null = 200) => {
      setup.claim.mockResolvedValue({ kind: 'REPLAY', status, body });
      return runWithContext(saga, () => setup.issue(command));
    };
    return { ...setup, row, replay, body: toTransactionDetailView(row) };
  }

  describe('cancellation funding evidence', () => {
    function created() {
      const setup = confirmation();
      setup.claim.mockResolvedValue({ kind: 'PROCEED', token: 'claim-token' });
      Object.assign(setup.row, { status: 'CREATED', fundsHeld: false, ...noAuthority });
      setup.tx.$queryRaw.mockResolvedValue([{ now: authorisedAt }]);
      setup.repository.transition.mockResolvedValue(1);
      return setup;
    }

    it('checks payer evidence under lock on both calls and records the cancellation only once', async () => {
      const setup = confirmation(true);
      Object.assign(setup.row, { status: 'CREATED', ...noAuthority });
      const { controller, idempotencyKey } = recordingStore(setup);
      const caller = { ...admin(payer), issuer: 'issuer', subject: 'subject' };
      const issue = () =>
        runWithContext(caller, () => controller.cancel(id, key, { reason: 'requested' }));
      const first = await issue();
      expect(first.status).toBe('CANCELLED');
      await expect(issue()).resolves.toStrictEqual(first);
      const { tx, repository, ledger, wallets } = setup;
      expect(tx.$queryRaw).toHaveBeenCalledWith(
        expect.arrayContaining([expect.stringContaining('FOR SHARE')]),
        id,
        payer,
      );
      expect(tx.walletHold.findFirst).toHaveBeenCalledTimes(2);
      expect(tx.journal.findFirst).toHaveBeenCalledTimes(2);
      for (const call of [1, 2]) {
        expect(tx.walletHold.findFirst).toHaveBeenNthCalledWith(call, {
          where: {
            organizationId: payer,
            wallet: { organizationId: payer },
            referenceType: 'TRANSACTION',
            reference: id,
          },
          select: { id: true },
        });
        expect(tx.journal.findFirst).toHaveBeenNthCalledWith(call, {
          where: { organizationId: payer, transactionId: id, journalType: 'FUNDS_HELD' },
          select: { id: true },
        });
      }
      expect(repository.transition).toHaveBeenCalledTimes(1);
      expect(ledger.enqueue).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(ledger.post).not.toHaveBeenCalled();
      for (const operation of Object.values(wallets)) expect(operation).not.toHaveBeenCalled();
    });

    it('conceals the order before claiming a key or probing the payer’s funding', async () => {
      const setup = created();
      await expect(
        runWithContext(admin(foreign), () => setup.issue('cancel')),
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(setup.claim).not.toHaveBeenCalled();
      expect(setup.tx.walletHold.findFirst).not.toHaveBeenCalled();
      expect(setup.tx.journal.findFirst).not.toHaveBeenCalled();
      setup.expectNoEffects();
    });

    it('does not interpret an unavailable journal as an empty one', async () => {
      const setup = created();
      const unavailable = new Error('Journal unavailable');
      setup.tx.journal.findFirst.mockRejectedValue(unavailable);
      await expect(runWithContext(saga, () => setup.issue('cancel'))).rejects.toBe(unavailable);
      setup.expectNoEffects();
      expect(setup.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(setup.release).toHaveBeenCalledTimes(1);
    });

    it.each(['fundsHeld', 'settlementBarred'] as const)(
      'refuses locked %s evidence',
      async (flag) => {
        const setup = created();
        setup.row[flag] = true;
        await expect(runWithContext(saga, () => setup.issue('cancel'))).rejects.toMatchObject({
          code: 'BUSINESS_RULE_VIOLATION',
        });
        setup.expectNoEffects();
        expect(setup.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
        expect(setup.release).toHaveBeenCalledTimes(1);
      },
    );

    describe.each(['walletHold', 'journal'] as const)('%s alone', (source) => {
      it('blocks CREATED cancellation before write or key completion', async () => {
        const setup = created();
        const probe = setup.tx[source].findFirst.mockResolvedValue({ id: 'existing' });
        await expect(runWithContext(saga, () => setup.issue('cancel'))).rejects.toMatchObject({
          code: 'BUSINESS_RULE_VIOLATION',
        });
        expect(probe.mock.invocationCallOrder[0]).toBeGreaterThan(
          setup.repository.lockForUpdate.mock.invocationCallOrder[0]!,
        );
        setup.expectNoEffects();
        expect(setup.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
        expect(setup.release).toHaveBeenCalledTimes(1);
      });

      it('invalidates a retained answer without changing it', async () => {
        const setup = terminalReplay('cancel');
        const probe = setup.tx[source].findFirst.mockResolvedValue({ id: 'existing' });
        await expect(setup.replay(setup.body)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
        expect(probe.mock.invocationCallOrder[0]).toBeGreaterThan(
          setup.tx.$queryRaw.mock.invocationCallOrder[0]!,
        );
        setup.expectReadOnly();
        expect(setup.tx.idempotencyKey.updateMany).not.toHaveBeenCalled();
      });
    });

    it.each([{ heldAt: authorisedAt }, { cancelledBy: null }, { organizationId: foreign }])(
      'rejects inconsistent terminal evidence after waiting for the lock %#',
      async (patch) => {
        const setup = terminalReplay('cancel');
        setup.tx.transaction.findFirst.mockResolvedValue({ ...setup.row, ...patch });
        await expect(setup.replay(setup.body)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
        setup.expectReadOnly();
      },
    );

    it('does not trust an earlier read if the scoped row cannot be locked', async () => {
      const setup = terminalReplay('cancel');
      setup.tx.$queryRaw.mockResolvedValue([]);
      await expect(setup.replay(setup.body)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      setup.expectReadOnly();
      expect(setup.tx.walletHold.findFirst).not.toHaveBeenCalled();
      expect(setup.tx.journal.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('held refund replay', () => {
    function heldRefund() {
      const setup = terminalReplay('refund', authorisedAt);
      const proof = refundEvidence(setup, 'economic-service');
      return { ...setup, proof };
    }

    async function expectRejected(
      setup: ReturnType<typeof terminalReplay>,
      fundingHoldId?: string,
    ): Promise<void> {
      const result = setup.replay(setup.body);
      await expect(result).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      await expect(result).rejects.not.toThrow(/private|ORG-FOREIGN|TX_B|JRN_|HOLD_|9007199/);
      setup.expectReadOnly(fundingHoldId);
    }

    it('replays the original saga response with the two payer legs in either order', async () => {
      const { replay, body, proof, expectReadOnly } = heldRefund();
      await expect(replay(body)).resolves.toStrictEqual(body);
      expectReadOnly(proof.hold.id);
    });

    it.each([
      ['unfunded', [{ funded: false }]],
      ['missing', []],
      ['indeterminate', [{ funded: null }]],
    ] as const)(
      'rejects balanced refund legs when the hold funding proof is %s',
      async (_, rows) => {
        const setup = heldRefund();
        setup.client.$queryRaw.mockResolvedValue(rows);
        await expectRejected(setup, setup.proof.hold.id);
      },
    );

    it('cannot treat missing evidence as an unheld refund once the row claimed escrow', async () => {
      await expectRejected(terminalReplay('refund', authorisedAt));
    });

    it('rejects a refund journal without its hold even if the row never said HELD', async () => {
      const setup = terminalReplay('refund');
      refundEvidence(setup, 'economic-service');
      setup.walletHold.findMany.mockResolvedValue([]);
      await expectRejected(setup);
    });

    it.each(['missing hold', 'missing journal', 'extra hold', 'extra journal'])(
      'rejects a %s',
      async (fault) => {
        const setup = heldRefund();
        const { hold, journal } = setup.proof;
        if (fault === 'missing hold') setup.walletHold.findMany.mockResolvedValue([]);
        if (fault === 'missing journal') setup.journal.findMany.mockResolvedValue([]);
        if (fault === 'extra hold')
          setup.walletHold.findMany.mockResolvedValue([hold, { ...hold, id: 'HOLD_2' }]);
        if (fault === 'extra journal')
          setup.journal.findMany.mockResolvedValue([journal, { ...journal, id: 'JRN_2' }]);
        await expectRejected(setup);
      },
    );

    it.each([
      ['hold', { organizationId: foreign }],
      ['hold', { reference: 'TX_B' }],
      ['hold', { referenceType: 'ORDER' }],
      ['hold', { walletId: 'WAL_2' }],
      ['hold', { status: 'ACTIVE' }],
      ['hold', { status: 'RELEASED' }],
      ['hold', { currency: 'USD' }],
      ['hold', { amountMinor: gross - 1n }],
      ['hold', { resolvedBy: foreign }],
      ['hold', { resolvedAt: null }],
      ['hold', { resolutionNote: 'private' }],
      ['hold', { resolvedJournalId: null }],
      ['hold', { resolvedJournalId: 'JRN_2' }],
      ['wallet', { organizationId: foreign }],
      ['wallet', { currency: 'USD' }],
      ['journal', { organizationId: foreign }],
      ['journal', { transactionId: 'TX_B' }],
      ['journal', { journalType: 'SETTLEMENT' }],
      ['journal', { postedAt: null }],
      ['journal', { postedBy: foreign }],
      ['journal', { reversesId: 'JRN_2' }],
      ['journal', { reversedBy: { id: 'JRN_2' } }],
      ['debit', { amountMinor: gross - 1n }],
      ['credit', { amountMinor: gross + 1n }],
      ['debit', { direction: 'CREDIT' }],
      ['credit', { direction: 'DEBIT' }],
      ['debit', { organizationId: foreign }],
      ['credit', { currency: 'USD' }],
      ['escrow', { purpose: 'WALLET' }],
      ['walletAccount', { purpose: 'ESCROW' }],
      ['escrow', { accountType: 'ASSET' }],
      ['walletAccount', { organizationId: foreign }],
      ['escrow', { currency: 'USD' }],
    ] as const)('rejects mismatched %s evidence %#', async (part, patch) => {
      const setup = heldRefund();
      const { hold, journal, debit, credit } = setup.proof;
      const records = {
        hold,
        wallet: hold.wallet,
        journal,
        debit,
        credit,
        escrow: debit.account,
        walletAccount: credit.account,
      };
      Object.assign(records[part], patch);
      await expectRejected(setup);
    });

    it.each(['missing', 'extra', 'balanced but short'])(
      'rejects %s journal legs',
      async (fault) => {
        const setup = heldRefund();
        const { journal, debit, credit } = setup.proof;
        if (fault === 'missing') journal.entries = [debit];
        if (fault === 'extra') journal.entries.push(credit);
        if (fault === 'balanced but short') debit.amountMinor = credit.amountMinor = gross - 1n;
        await expectRejected(setup);
      },
    );
  });

  describe.each(['refund', 'cancel'] as const)('%s replay', (command) => {
    const refund = command === 'refund';
    const actorField = refund ? 'refundedBy' : 'cancelledBy';
    const timeField = refund ? 'refundedAt' : 'cancelledAt';
    const terminal = () => terminalReplay(command);

    it('replays an unheld transaction without requiring a posting', async () => {
      const { body, replay, walletHold, journal, expectReadOnly } = terminal();
      await expect(replay(body)).resolves.toStrictEqual(body);
      expect(walletHold.findMany).toHaveBeenCalledTimes(refund ? 1 : 0);
      expect(journal.findMany).toHaveBeenCalledTimes(refund ? 1 : 0);
      expectReadOnly();
    });

    it.each([201, null, 409])('refuses recorded HTTP %s', async (status) => {
      const { body, replay, expectReadOnly } = terminal();
      await expect(replay(body, status)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expectReadOnly();
    });

    it.each([
      { id: 'TX_B' },
      { organizationId: foreign },
      { counterpartyOrganizationId: foreign },
      { grossAmountMinor: '9007199254740992' },
      { netAmountMinor: '1' },
      { commissionAmountMinor: '1' },
      { currency: 'USD' },
      { failureReason: 'private' },
      { status: refund ? 'CANCELLED' : 'REFUNDED' },
      { legs: [] },
      { settlement: { journalId: 'foreign' } },
    ])('rejects altered field %#', async (patch) => {
      const { body, replay, expectReadOnly } = terminal();
      const result = replay({ ...body, ...patch, private: 'private' });
      await expect(result).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      await expect(result).rejects.not.toThrow(/private|ORG-FOREIGN|TX_B/);
      expectReadOnly();
    });

    it.each([
      { [actorField]: foreign },
      { [timeField]: null },
      { failureReason: 'private' },
      { status: 'HELD' },
      { [refund ? 'cancelledAt' : 'refundedAt']: later },
    ])('requires independent terminal evidence %#', async (patch) => {
      const { row, replay, expectReadOnly } = terminal();
      Object.assign(row, patch);
      await expect(replay(toTransactionDetailView(row))).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expectReadOnly();
    });

    it.each([null, 'private', []])('refuses malformed response %#', async (value) => {
      const { replay, expectReadOnly } = terminal();
      await expect(replay(value)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expectReadOnly();
    });

    it('rejects a foreign leg even when both the row and body carry it', async () => {
      const { row, replay, expectReadOnly } = terminal();
      row.legs.forEach((leg) => {
        if (leg.role === 'PAYER') leg.organizationId = foreign;
      });
      await expect(replay(toTransactionDetailView(row))).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expectReadOnly();
    });

    it('checks nested amounts and projects only public historical fields', async () => {
      const { body, replay, expectNoEffects } = terminal();
      await expect(
        replay({ ...body, legs: body.legs.map((leg) => ({ ...leg, amountMinor: '1' })) }),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      const legs = body.legs.slice().reverse();
      const stored: Record<string, unknown> = {
        ...body,
        private: 'private',
        legs: legs.map((leg) => ({ ...leg, secret: 'private' })),
      };
      delete stored.resolvedDisputeId;
      await expect(replay(stored)).resolves.toStrictEqual({ ...body, legs });
      expectNoEffects();
    });

    it('rechecks party access after reading the key', async () => {
      const { row, repository, body, replay, walletHold, journal, expectReadOnly } = terminal();
      repository.findByIdForParty.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
      await expect(replay(body)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(walletHold.findMany).not.toHaveBeenCalled();
      expect(journal.findMany).not.toHaveBeenCalled();
      expectReadOnly();
    });

    it('replays a committed response only for its original principal, without new effects', async () => {
      const setup = confirmation(true);
      const { row, ledger, wallets, repository } = setup;
      Object.assign(row, {
        status: refund ? 'HELD' : 'CREATED',
        heldAt: refund ? authorisedAt : null,
        fundsHeld: refund,
        ...noAuthority,
      });
      wallets.refundHold.mockResolvedValue({ amountMinor: row.grossAmountMinor });
      const { controller, record, idempotencyKey } = recordingStore(setup);
      const caller = { ...admin(refund ? payee : payer), issuer: 'issuer', subject: 'subject' };
      const issue = (actor = caller) =>
        runWithContext(actor, () => controller[command](id, key, { reason: 'requested' }));
      const original = await issue();
      expect(original).toStrictEqual(toTransactionDetailView(row));
      if (refund) refundEvidence(setup, caller.userId);
      await expect(issue({ ...caller, userId: 'subject' })).resolves.toStrictEqual(original);
      await expect(issue({ ...caller, subject: 'other' })).rejects.toMatchObject({
        code: 'IDEMPOTENCY_KEY_REUSED',
      });
      await expect(
        runWithContext(caller, () => controller[command](id, key, { reason: 'different' })),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      record.responseBody = { ...original, private: 'private' };
      await expect(issue()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      // A genuine pre-digest key still needs the original actor and public evidence.
      const binding = record.claimToken;
      record.claimToken = null;
      await expect(issue()).resolves.toStrictEqual(original);
      record.claimToken = binding;
      record.responseBody = original;
      Object.assign(row, { [actorField]: foreign });
      await expect(issue()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      record.actorHash = null;
      await expect(issue()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      expect(repository.transition).toHaveBeenCalledTimes(1);
      expect(repository.lockForUpdate).toHaveBeenCalledTimes(1);
      expect(ledger.enqueue).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(wallets.refundHold).toHaveBeenCalledTimes(refund ? 1 : 0);
    });
  });

  it('authorises a never-held CREATED obligation without a wallet', async () => {
    const setup = confirmation();
    Object.assign(setup.row, {
      status: 'CREATED',
      fundsHeld: false,
      settlementBarred: false,
      settlementAuthorisedAt: null,
      settlementAuthorisedBy: null,
      settlementAuthorisedService: null,
      settlementAuthorisationKey: null,
    });
    const { controller } = recordingStore(setup);
    await expect(runWithContext(saga, () => controller.authorise(id, key))).resolves.toMatchObject({
      status: 'PENDING_SETTLEMENT',
    });
    expect(setup.walletRepository.findByOrganizationUnscoped).not.toHaveBeenCalled();
    expect(setup.repository.transition).toHaveBeenCalledTimes(1);
    expect(setup.ledger.enqueue).toHaveBeenCalledTimes(1);
    expect(setup.ledger.post).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'replays the committed D1 receipt across D2 without repeating the effect, human=%s',
    async (human) => {
      const {
        row,
        body: erased,
        service,
        repository,
        tx,
        ledger,
        wallets,
        walletRepository,
        wallet,
        hold,
        client,
        walletHold,
      } = escrowConfirmation(human);
      Object.assign(row, resolvedD1, {
        status: 'HELD',
        settlementAuthorisedAt: null,
        settlementAuthorisedBy: null,
        settlementAuthorisedService: null,
        settlementAuthorisationKey: null,
      });
      const { controller, record, idempotencyKey } = recordingStore({
        tx,
        row,
        repository,
        service,
      });
      const caller = human ? { ...admin(payer), issuer: 'issuer', subject: 'subject' } : saga;
      const issue = () => runWithContext(caller, () => controller.authorise(id, key));
      walletRepository.isHoldFunded.mockResolvedValueOnce(true);
      const original = await issue();
      expect(original).toStrictEqual(toTransactionDetailView(row));
      expect(original.disputeId).toBe('DSP_1');
      expect(original.resolvedDisputeId).toBe('DSP_1');
      expect(record.responseBody).toStrictEqual(original);
      expect(walletRepository.lock).toHaveBeenCalledWith(tx, [wallet.id], payer);
      expect(walletRepository.findActiveHold).toHaveBeenCalledWith(tx, {
        walletId: wallet.id,
        organizationId: payer,
        reference: id,
        referenceType: 'TRANSACTION',
      });
      expect(walletRepository.isHoldFunded.mock.calls).toEqual([[tx, hold.id]]);
      const calls = [
        repository.lockForUpdate,
        walletRepository.lock,
        walletRepository.findActiveHold,
        walletRepository.isHoldFunded,
        repository.transition,
      ].map((fn) => fn.mock.invocationCallOrder[0]!);
      expect(calls).toEqual([...calls].sort((a, b) => a - b));
      await expect(
        runWithContext({ ...caller, organizationId: foreign }, () => controller.authorise(id, key)),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(idempotencyKey.findUnique).not.toHaveBeenCalled();

      // Even if the live row still matches, a damaged binding cannot fall back to legacy.
      const binding = record.claimToken;
      record.claimToken = `${binding}:damaged`;
      await expect(issue()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      record.claimToken = binding;
      // JSONB does not preserve the insertion order of object keys.
      record.responseBody = Object.fromEntries(Object.entries(original).reverse());
      await expect(issue()).resolves.toStrictEqual(original);

      Object.assign(row, {
        status: 'DISPUTED',
        disputeId: 'DSP_2',
        disputedAt: later,
        disputeReason: 'private',
      });
      await expect(issue()).resolves.toStrictEqual(original);
      Object.assign(row, {
        status: 'PENDING_SETTLEMENT',
        resolvedDisputeId: 'DSP_2',
        disputeResolvedAt: later,
        disputeResolution: 'private resolution',
      });
      await expect(issue()).resolves.toStrictEqual(original);

      const { resolvedDisputeId, ...missing } = original;
      expect(resolvedDisputeId).toBe('DSP_1');
      for (const corrupt of [
        erased,
        missing,
        toTransactionDetailView(row),
        { ...original, disputeReason: 'private' },
        { ...original, disputeResolution: 'private' },
        { ...original, disputedBy: foreign },
        { ...original, disputeId: 'DSP_2' },
      ]) {
        record.responseBody = corrupt;
        const result = issue();
        await expect(result).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
        await expect(result).rejects.not.toThrow(/private|ORG-FOREIGN/);
      }

      repository.findByIdForParty.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
      await expect(issue()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      record.responseBody = original;
      client.$queryRaw.mockResolvedValueOnce([{ funded: false }]);
      await expect(issue()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      await expect(issue()).resolves.toStrictEqual(original);
      expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
      expect(repository.transition).toHaveBeenCalledTimes(1);
      expect(repository.lockForUpdate).toHaveBeenCalledTimes(1);
      expect(walletRepository.isHoldFunded.mock.calls).toEqual([
        [tx, hold.id],
        ...walletHold.findMany.mock.calls.map(() => [client, hold.id]),
      ]);
      expect(ledger.enqueue).toHaveBeenCalledTimes(1);
      expect(ledger.post).not.toHaveBeenCalled();
      for (const effect of Object.values(wallets)) expect(effect).not.toHaveBeenCalled();
    },
  );

  it('projects only the original public fields after a new dispute', async () => {
    const { row, body, replay, expectReadOnly, walletHold, hold } = escrowConfirmation();
    Object.assign(row, {
      status: 'DISPUTED',
      disputeId: 'DSP_2',
      disputeReason: 'private',
      disputedAt: later,
    });
    const stored = {
      ...body,
      internal: 'private',
      settlementAuthorisation: { ...authority, internal: 'private' },
      legs: body.legs.map((leg) => ({ ...leg, internal: 'private' })).reverse(),
    };
    await expect(replay(stored)).resolves.toStrictEqual({
      ...body,
      legs: [...body.legs].reverse(),
    });
    expect(walletHold.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: payer,
          wallet: { organizationId: payer },
          reference: id,
          referenceType: 'TRANSACTION',
        },
        take: 2,
      }),
    );
    expectReadOnly(hold.id);
  });

  it('preserves a human confirmation across token refresh and later settlement', async () => {
    const { row, body, replay, expectReadOnly, originalHold } = escrowConfirmation(true);
    originalHold.status = 'RELEASED';
    Object.assign(row, {
      status: 'SETTLED',
      fundsHeld: false,
      settledAt: later,
      netAmountMinor: gross - 1n,
      commissionAmountMinor: 1n,
      settlement: { id: 'STL_1', journalId: 'JRN_1', settledAt: later },
    });
    const { resolvedDisputeId, ...legacy } = body;
    expect(resolvedDisputeId).toBeNull();
    expect(body.settlementAuthorisation?.idempotencyKey).toBeNull();
    await expect(replay(legacy)).resolves.toStrictEqual(body);
    expectReadOnly(originalHold.id);
  });
});

describe.each(commands)('%s authorization before key access', (command) => {
  describe.each(['fresh', 'conflicting', 'retained'] as const)('%s key', (state) => {
    it.each([
      { scenario: 'disabled order', profile: rewards, caller: saga, refusal: disabled },
      {
        scenario: 'foreign party',
        profile: rewards,
        caller: { ...saga, organizationId: 'ORG-OTHER' },
        refusal: { code: 'NOT_FOUND' },
      },
      {
        scenario: 'revoked authority',
        profile: parts,
        caller: union,
        refusal: { code: 'FORBIDDEN' },
      },
    ])('refuses $scenario without consulting the store', async ({ profile, caller, refusal }) => {
      const { issue, run, claim, repository, hierarchy, expectNoEffects } = commandFixture(
        profile,
        state,
      );
      await runWithContext(caller, async () => {
        await expect(issue(command)).rejects.toMatchObject(refusal);
      });
      if (caller === union)
        expect(hierarchy.withinVersion).toHaveBeenCalledWith(union.organizationId, payer);
      expect(run).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(repository.lockForUpdate).not.toHaveBeenCalled();
      expectNoEffects();
    });
  });

  it('preserves conflicts for an authorized caller', async () => {
    const { issue, claim, expectNoEffects } = commandFixture(parts, 'conflicting');
    await runWithContext(saga, async () => {
      await expect(issue(command)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    });
    expect(claim).toHaveBeenCalledTimes(1);
    expectNoEffects();
  });

  it.each(['fresh', 'retained'] as const)('rechecks authority after a %s claim', async (state) => {
    const { issue, hierarchy, repository, claim, release, expectNoEffects } = commandFixture(
      rfq,
      state,
      'PROCUREMENT_ORDER',
    );
    hierarchy.withinVersion.mockResolvedValueOnce({ hierarchyVersion: 1 });
    await runWithContext(union, async () => {
      await expect(issue(command)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(hierarchy.withinVersion).toHaveBeenCalledTimes(2);
    expect(repository.lockForUpdate).toHaveBeenCalledTimes(state === 'fresh' ? 1 : 0);
    expect(release).toHaveBeenCalledTimes(state === 'fresh' ? 1 : 0);
    expectNoEffects();
  });
});
