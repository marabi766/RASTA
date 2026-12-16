import { createSystemContext, RastaError, runWithContext } from '@rasta/nest-common';
import { SettlementController } from '../settlement/settlement.controller';
import { SettlementService } from '../settlement/settlement.service';
import { IdempotencyStore } from '../shared/idempotency';
import { toTransactionDetailView } from '../shared/views';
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

function fixture(profile: string | undefined, transactionType = order, store?: IdempotencyStore) {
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
  const tx = {
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn(),
    transaction: { updateMany: jest.fn() },
    idempotencyKey: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  };
  const prisma = {
    transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
  } as never;
  const repository = {
    lockForUpdate: jest.fn(async () => row),
    findByIdForParty: jest.fn(async (): Promise<typeof row | null> => row),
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
    unused,
    store ?? (replay as never),
    hierarchy as never,
  );
  const settle = () => controller.settle(key, { transactionId: id });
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
    ledger,
    wallets,
    repository,
    settle,
    grantFor,
    expectNoEffects,
  };
}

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

it.each([
  [parts, order],
  [rewards, 'PROCUREMENT_ORDER'],
  [undefined, 'MAINTENANCE_SERVICE'],
])('allows eligible refund access under %s for %s', async (profile, transactionType) => {
  const { service, wallets, settle } = fixture(profile, transactionType);
  const stop = new Error('test stops at the wallet boundary');
  wallets.refundHold.mockRejectedValue(stop);
  await runWithContext(admin(payee), async () => {
    await expect(service.assertMayReplay(id, 'REFUND')).resolves.toBeUndefined();
    await expect(service.refund(id, 'refund')).rejects.toBe(stop);
  });
  expect(wallets.refundHold).toHaveBeenCalledTimes(1);
  await runWithContext(admin(payer), async () => {
    await expect(settle()).resolves.toBeUndefined();
  });
});

const commands = ['authorise', 'dispute', 'resolveDispute', 'refund', 'cancel'] as const;
const union = { ...admin('ORG-UNION'), roles: ['UNION_ADMIN'] };

function commandFixture(
  profile: string,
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
  return { ...setup, issue, run, claim, release };
}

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

  it('replays the original response for the authorized payer without settling again', async () => {
    const { settle, row, claim, repository, release, grantFor, expectNoEffects } = commandFixture(
      parts,
      'retained',
    );
    row.status = 'SETTLED';
    const body = { transactionId: id, settlementId: 'SET_SAMPLE', netAmountMinor: '1000' };
    claim.mockResolvedValue({ kind: 'REPLAY', status: 201, body });
    await runWithContext(saga, async () => {
      await expect(settle()).resolves.toEqual(body);
    });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(repository.findByIdForParty).toHaveBeenCalledTimes(2);
    expect(repository.lockForUpdate).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(grantFor).not.toHaveBeenCalled();
    expectNoEffects();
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
    const row = Object.assign(setup.row, {
      status: 'PENDING_SETTLEMENT',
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
    function expectReadOnly(): void {
      expect(setup.repository.findByIdForParty.mock.calls).toEqual([[id], [id]]);
      expect(setup.repository.lockForUpdate).not.toHaveBeenCalled();
      expect(setup.release).not.toHaveBeenCalled();
      setup.expectNoEffects();
    }
    return { ...setup, row, body, replay, expectReadOnly };
  }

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
    const { row, body, replay, expectReadOnly } = confirmation();
    Object.assign(row, patch);
    await expect(replay(body)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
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
    tx.$queryRaw.mockResolvedValue([{ now: authorisedAt }]);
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

  describe.each(['refund', 'cancel'] as const)('%s replay', (command) => {
    const refund = command === 'refund';
    const actorField = refund ? 'refundedBy' : 'cancelledBy';
    const timeField = refund ? 'refundedAt' : 'cancelledAt';
    const noAuthority = {
      settlementAuthorisedAt: null,
      settlementAuthorisedBy: null,
      settlementAuthorisedService: null,
      settlementAuthorisationKey: null,
    };
    function terminal() {
      const setup = confirmation();
      const { row } = setup;
      Object.assign(row, {
        status: refund ? 'REFUNDED' : 'CANCELLED',
        failureReason: 'requested',
        refundedAt: refund ? later : null,
        refundedBy: refund ? 'economic-service' : null,
        cancelledAt: refund ? null : later,
        cancelledBy: refund ? null : 'economic-service',
        ...(!refund && noAuthority),
      });
      const replay = (body: unknown, status: number | null = 200) => {
        setup.claim.mockResolvedValue({ kind: 'REPLAY', status, body });
        return runWithContext(saga, () => setup.issue(command));
      };
      return { ...setup, row, replay, body: toTransactionDetailView(row) };
    }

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
      const { row, repository, body, replay, expectReadOnly } = terminal();
      repository.findByIdForParty.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
      await expect(replay(body)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expectReadOnly();
    });

    it('replays a committed response only for its original principal, without new effects', async () => {
      const setup = confirmation(true);
      const { row, ledger, wallets, repository } = setup;
      Object.assign(row, {
        status: refund ? 'HELD' : 'CREATED',
        fundsHeld: refund,
        ...noAuthority,
      });
      const { controller, record, idempotencyKey } = recordingStore(setup);
      const caller = { ...admin(refund ? payee : payer), issuer: 'issuer', subject: 'subject' };
      const issue = (actor = caller) =>
        runWithContext(actor, () => controller[command](id, key, { reason: 'requested' }));
      const original = await issue();
      expect(original).toStrictEqual(toTransactionDetailView(row));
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

  it.each([false, true])(
    'replays the committed D1 receipt across D2 without repeating the effect, human=%s',
    async (human) => {
      const { row, body: erased, service, repository, tx, ledger, wallets } = confirmation(human);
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
      const original = await issue();
      expect(original).toStrictEqual(toTransactionDetailView(row));
      expect(original.disputeId).toBe('DSP_1');
      expect(original.resolvedDisputeId).toBe('DSP_1');
      expect(record.responseBody).toStrictEqual(original);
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
      await expect(issue()).resolves.toStrictEqual(original);
      expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
      expect(repository.transition).toHaveBeenCalledTimes(1);
      expect(repository.lockForUpdate).toHaveBeenCalledTimes(1);
      expect(ledger.enqueue).toHaveBeenCalledTimes(1);
      expect(ledger.post).not.toHaveBeenCalled();
      for (const effect of Object.values(wallets)) expect(effect).not.toHaveBeenCalled();
    },
  );

  it('projects only the original public fields after a new dispute', async () => {
    const { row, body, replay, expectReadOnly } = confirmation();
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
    expectReadOnly();
  });

  it('preserves a human confirmation across token refresh and later settlement', async () => {
    const { row, body, replay, expectReadOnly } = confirmation(true);
    Object.assign(row, {
      status: 'SETTLED',
      settledAt: later,
      netAmountMinor: gross - 1n,
      commissionAmountMinor: 1n,
      settlement: { id: 'STL_1', journalId: 'JRN_1', settledAt: later },
    });
    const { resolvedDisputeId, ...legacy } = body;
    expect(resolvedDisputeId).toBeNull();
    expect(body.settlementAuthorisation?.idempotencyKey).toBeNull();
    await expect(replay(legacy)).resolves.toStrictEqual(body);
    expectReadOnly();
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
