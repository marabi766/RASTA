import { createSystemContext, RastaError, runWithContext } from '@rasta/nest-common';
import { SettlementController } from '../settlement/settlement.controller';
import { SettlementService } from '../settlement/settlement.service';
import { IdempotencyStore } from '../shared/idempotency';
import { createTransactionSchema } from './dto';
import { TransactionController } from './transaction.controller';
import { TransactionService } from './transaction.service';

const parts = JSON.stringify({ provinceId: 'sample', modules: ['parts'] });
const rewards = JSON.stringify({ provinceId: 'sample', modules: ['rewards'] });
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

function fixture(profile: string | undefined, transactionType = order) {
  const provider = { simulated: true };
  const env = {
    RASTA_PROVINCE_PROFILE: profile,
    ECONOMIC_REFUND_BY_PAYEE_ENABLED: true,
  } as never;
  const row = {
    id,
    organizationId: payer,
    transactionType,
    status: 'HELD',
    fundsHeld: true,
    currency: 'IRR',
    counterpartyOrganizationId: payee,
  };
  const tx = { $executeRaw: jest.fn(), transaction: { updateMany: jest.fn() } };
  const prisma = {
    transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
  } as never;
  const repository = {
    lockForUpdate: jest.fn(async () => row),
    findByIdForParty: async () => row,
    findBySource: jest.fn().mockResolvedValue(row),
    heldProven: async () => new Set([id]),
    create: jest.fn(),
    transition: jest.fn(),
  };
  const wallet = { id: 'WAL_1', organizationId: payer };
  const walletRepository = {
    findByOrganizationUnscoped: jest.fn().mockResolvedValue(wallet),
    lock: jest.fn().mockResolvedValue([wallet]),
    findActiveHold: jest.fn().mockResolvedValue({ id: 'HOLD_1' }),
  };
  const wallets = {
    getOrOpen: jest.fn(),
    placeHold: jest.fn(),
    refundHold: jest.fn(),
    resolveCounterpartyWallet: jest.fn(),
    markHoldReleased: jest.fn(),
  };
  const ledger = { post: jest.fn(), enqueue: jest.fn(), resolveAccount: jest.fn() };
  const unused = {} as never;
  const hierarchy = { withinVersion: jest.fn().mockResolvedValue(null) };
  const service = new TransactionService(
    prisma,
    repository as never,
    wallets as never,
    walletRepository as never,
    env,
    ledger as never,
    unused,
    hierarchy as never,
    provider,
  );
  const settlements = new SettlementService(
    prisma,
    ledger as never,
    wallets as never,
    walletRepository as never,
    repository as never,
    unused,
    unused,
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
  const controller = new SettlementController(
    settlements,
    service,
    unused,
    unused,
    replay as never,
    unused,
  );
  const replaySettlement = () => controller.settle(key, { transactionId: id });
  function expectNoEffects(): void {
    for (const effect of [
      ...Object.values(walletRepository),
      ...Object.values(wallets),
      ...Object.values(ledger),
      repository.create,
      repository.transition,
      tx.transaction.updateMany,
    ])
      expect(effect).not.toHaveBeenCalled();
  }
  return {
    service,
    hierarchy,
    settlements,
    provider,
    row,
    tx,
    wallets,
    repository,
    replaySettlement,
    expectNoEffects,
  };
}

it.each([
  { profile: parts, simulated: false, denied: { code: 'UPSTREAM_UNAVAILABLE' } },
  { profile: rewards, simulated: true, denied: disabled },
])(
  'blocks order commands and replays for $profile when simulated=$simulated',
  async ({ profile, simulated, denied }) => {
    const { service, settlements, provider, row, tx, replaySettlement, expectNoEffects } =
      fixture(profile);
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
      await expect(replaySettlement()).rejects.toMatchObject(denied);
    });
    expectNoEffects();
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1); // Settlement savepoint only.
  },
);

it('blocks disabled order obligations before looking up an event duplicate', async () => {
  const { service, tx, repository, expectNoEffects } = fixture(rewards);
  await runWithContext(saga, async () => {
    await expect(
      service.recordAuthorisedObligation(tx as never, {
        organizationId: payer,
        counterpartyOrganizationId: payee,
        transactionType: order,
        businessLine: null,
        grossAmountMinor: 1000n,
        currency: 'IRR',
        occurredAt: new Date('2026-01-01T00:00:00Z'),
        sourceType: 'ORDER',
        sourceReference: 'ORD_1',
        causationId: 'EVT_1',
      }),
    ).rejects.toMatchObject(disabled);
  });
  expect(repository.findBySource).not.toHaveBeenCalled();
  expectNoEffects();
});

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
  undefined,
  '{',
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
  const { service, replaySettlement, expectNoEffects } = fixture(profile);
  const hidden = { code: 'NOT_FOUND' };
  await runWithContext(admin('ORG-OTHER'), async () => {
    await expect(service.refund(id, 'refund')).rejects.toMatchObject(hidden);
    await expect(service.assertMayReplay(id, 'REFUND')).rejects.toMatchObject(hidden);
    await expect(service.assertMayReplay(id, 'READ')).rejects.toMatchObject(hidden);
    await expect(replaySettlement()).rejects.toMatchObject(hidden);
  });
  expectNoEffects();
});

it.each([
  [parts, order],
  [rewards, 'PROCUREMENT_ORDER'],
  [undefined, 'MAINTENANCE_SERVICE'],
])('allows eligible refund access under %s for %s', async (profile, transactionType) => {
  const { service, wallets, replaySettlement } = fixture(profile, transactionType);
  const stop = new Error('test stops at the wallet boundary');
  wallets.refundHold.mockRejectedValue(stop);
  await runWithContext(admin(payee), async () => {
    await expect(service.assertMayReplay(id, 'REFUND')).resolves.toBeUndefined();
    await expect(service.refund(id, 'refund')).rejects.toBe(stop);
  });
  expect(wallets.refundHold).toHaveBeenCalledTimes(1);
  await runWithContext(admin(payer), async () => {
    await expect(replaySettlement()).resolves.toBeUndefined();
  });
});

const commands = ['authorise', 'dispute', 'resolveDispute', 'refund', 'cancel'] as const;
const union = { ...admin('ORG-UNION'), roles: ['UNION_ADMIN'] };

function commandFixture(
  profile: string,
  keyState: 'fresh' | 'conflicting' | 'retained',
  type = order,
) {
  const setup = fixture(profile, type);
  const store = new IdempotencyStore({} as never, {} as never);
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
  return { ...setup, issue, run, claim, release };
}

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
      parts,
      state,
      'MAINTENANCE_SERVICE',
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
