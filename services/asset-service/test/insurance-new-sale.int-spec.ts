import { randomUUID } from 'node:crypto';
import { AssetRepository } from '../src/asset/asset.repository';
import { AssetService } from '../src/asset/asset.service';
import { hashRequest } from '../src/asset/idempotency';
import { createInsuranceService } from '../src/insurance/insurance.service';
import { NewSaleAttemptStore } from '../src/insurance/new-sale-attempt-store';
import { FixtureNewSaleProvider, NewSaleIssuanceAdapter } from '../src/insurance/new-sale-issuance';
import { fixtureOffers, fixtureSaleWindow } from '../src/insurance/insurance-quotes';
import { asActor, id, newPrisma, tenants } from './helpers';
import { clearingOwners } from './transfer-clearance.fake';

const comparison = {
  source: 'FIXTURE',
  window: fixtureSaleWindow(new Date('2028-02-28T12:00:00Z')),
  offers: fixtureOffers,
} as const;
const insurance = {
  compareQuotes: async (
    _assetId: string,
    _policyId?: string,
    _reviewed?: number | string,
    _overlap?: boolean,
    bindOwnership?: boolean,
  ) => (bindOwnership ? { ...comparison, ownershipBinding: 'a'.repeat(43) } : comparison),
};
const selection = {
  kind: 'REVIEWED',
  sample: 'sampleA',
  window: comparison.window,
  offer: comparison.offers.sampleA,
};
const timeoutMs = 100;

function saleReplica(client: ReturnType<typeof newPrisma>) {
  const repository = new AssetRepository(client);
  const assets = new AssetService(repository, undefined, clearingOwners());
  const service = createInsuranceService(repository, assets, {
    EXPIRY_WARNING_DAYS: 30,
    RASTA_PROVINCE_PROFILE: { provinceId: 'sample', modules: ['insurance'] },
  });
  const provider = new FixtureNewSaleProvider();
  return {
    service,
    repository,
    assets,
    adapter: new NewSaleIssuanceAdapter(
      service,
      provider,
      timeoutMs,
      new NewSaleAttemptStore(client),
    ),
    simulate: jest.spyOn(provider, 'simulate'),
    lookup: jest.spyOn(provider, 'lookup'),
  };
}

describe('durable fixture issuance', () => {
  const first = newPrisma();
  const second = newPrisma();
  const restarted = newPrisma();
  afterAll(async () => {
    await Promise.all([first.stop(), second.stop(), restarted.stop()]);
  });

  it('binds the authorized second quote to one durable simulation without issuing a policy', async () => {
    const org = tenants();
    const actor = { organizationId: org.a, userId: id('USR'), roles: ['FLEET_MANAGER'] };
    const where = { organizationId: org.a };
    const assetId = id('AST');
    const live = saleReplica(first);
    await asActor(actor, () =>
      first.client.asset.create({
        data: {
          ...where,
          id: assetId,
          name: 'لودر آزمون',
          type: 'LOADER',
          status: 'ACTIVE',
          createdBy: actor.userId,
          updatedBy: actor.userId,
        },
      }),
    );

    // Keep review and first dispatch on the same UTC day without freezing database I/O.
    jest.useFakeTimers({
      now: new Date('2028-02-28T12:00:00Z'),
      doNotFake: [
        'hrtime',
        'performance',
        'nextTick',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
      ],
    });
    try {
      const { window, offers, ownershipBinding } = await asActor(actor, () =>
        live.service.compareQuotes(assetId, undefined, undefined, false, true),
      );
      expect(ownershipBinding).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const offer = offers.sampleB;
      if (offer.status !== 'AVAILABLE' || offers.sampleA.status !== 'AVAILABLE') {
        throw new Error('Expected two available fixture quotes');
      }
      const reviewed = { kind: 'REVIEWED', sample: 'sampleB', window, offer };
      const command = { assetId, idempotencyKey: randomUUID(), selection: reviewed };
      const changes = [
        { sample: 'sampleA' },
        { offer: { ...offer, premiumMinor: offers.sampleA.premiumMinor } },
        { offer: { ...offer, deductibleMinor: offers.sampleA.deductibleMinor } },
        { window: fixtureSaleWindow(new Date(window.validFrom)) },
      ];
      await asActor(actor, async () => {
        for (const change of changes) {
          await expect(
            live.adapter.issue({ ...command, selection: { ...reviewed, ...change } }),
          ).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
        }
        await expect(first.client.idempotencyKey.count({ where })).resolves.toBe(0);
      });
      expect(live.simulate).not.toHaveBeenCalled();

      const result = await asActor(actor, () => live.adapter.issue(command));
      const key = hashRequest({ ...where, key: command.idempotencyKey });
      const requestHash = hashRequest({
        scope: key,
        userId: actor.userId,
        assetId,
        selection: reviewed,
        ownershipBinding,
      });
      expect(live.simulate.mock.calls).toEqual([[requestHash]]);
      expect(result).toEqual({ status: 'SIMULATED', reference: expect.stringMatching(/^SIM-/) });
      expect(live.lookup).not.toHaveBeenCalled();

      // The next day's quote has changed. Only the exact original review can replay.
      jest.setSystemTime(new Date(window.validFrom));
      const cold = saleReplica(restarted);
      for (const operation of ['issue', 'status'] as const) {
        const replay = () => cold.adapter[operation](command);
        await expect(asActor({ ...actor, roles: ['DRIVER'] }, replay)).rejects.toMatchObject({
          status: 403,
        });
        await expect(asActor({ ...actor, organizationId: org.b }, replay)).rejects.toMatchObject({
          status: 404,
        });
        await expect(asActor(actor, replay)).resolves.toEqual(result);
      }
      await asActor(actor, async () => {
        for (const change of changes) {
          await expect(
            cold.adapter.issue({ ...command, selection: { ...reviewed, ...change } }),
          ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
        }
        await expect(
          restarted.client.idempotencyKey.findMany({
            where,
            select: {
              endpoint: true,
              key: true,
              requestHash: true,
              state: true,
              responseBody: true,
            },
          }),
        ).resolves.toEqual([
          {
            endpoint: 'insurance:new-sale:fixture:v1',
            key,
            requestHash,
            state: 'COMPLETED',
            responseBody: result,
          },
        ]);
        await expect(restarted.client.insurancePolicy.count({ where })).resolves.toBe(0);
        await expect(restarted.client.insuranceClaim.count({ where })).resolves.toBe(0);
        await expect(restarted.client.assetTimelineEntry.count({ where })).resolves.toBe(0);
        await expect(restarted.client.outboxMessage.count({ where })).resolves.toBe(0);
      });
      const { repository, assets } = live;
      for (const [from, to] of [
        [org.a, org.b],
        [org.b, org.a],
      ] as const) {
        await repository.upsertOrganizationRef({
          id: to,
          name: 'سازمان آزمون',
          type: 'DEHYARI',
          status: 'ACTIVE',
          sourceEvent: 'itest',
        });
        await asActor({ ...actor, organizationId: from, roles: ['ORGANIZATION_ADMIN'] }, () =>
          assets.transfer(assetId, { toOrganizationId: to, reason: 'آزمون انتقال' }),
        );
      }
      for (const operation of ['issue', 'status'] as const) {
        await expect(asActor(actor, () => cold.adapter[operation](command))).rejects.toMatchObject({
          code: 'IDEMPOTENCY_KEY_REUSED',
        });
      }
      expect(cold.simulate).not.toHaveBeenCalled();
      expect(cold.lookup).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  function setup() {
    const org = tenants();
    const actor = { organizationId: org.a, userId: 'USR-ITEST-MANAGER' };
    const command = { assetId: 'AST-ITEST', idempotencyKey: randomUUID(), selection };
    const provider = new FixtureNewSaleProvider();
    const acknowledge = provider.simulate.bind(provider);
    const simulate = jest.spyOn(provider, 'simulate');
    const stores = [first, second, restarted].map((client) => new NewSaleAttemptStore(client));
    const adapters = stores.map(
      (store) => new NewSaleIssuanceAdapter(insurance, provider, timeoutMs, store),
    );
    return { org, actor, command, provider, acknowledge, simulate, stores, adapters };
  }

  it('races two clients on the unique insert, replays after restart and isolates tenant and input', async () => {
    const { org, actor, command, simulate, stores, adapters } = setup();
    // Force both readers past the initial miss before either can insert.
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let count = 0;
    for (const store of stores.slice(0, 2)) {
      const claim = store.claim.bind(store);
      jest.spyOn(store, 'claim').mockImplementationOnce(async (request) => {
        if (++count === 2) release();
        await ready;
        return claim(request);
      });
    }
    const [result, retry] = await Promise.all(
      adapters.slice(0, 2).map((adapter) => asActor(actor, () => adapter.issue(command))),
    );
    expect(result).toMatchObject({ status: 'SIMULATED' });
    expect(retry).toEqual(result);
    const cold = new FixtureNewSaleProvider();
    const dispatch = jest.spyOn(cold, 'simulate');
    const lookup = jest.spyOn(cold, 'lookup');
    const replay = new NewSaleIssuanceAdapter(
      insurance,
      cold,
      timeoutMs,
      new NewSaleAttemptStore(restarted),
    );
    await expect(asActor(actor, () => replay.issue(command))).resolves.toEqual(result);
    await expect(asActor(actor, () => replay.status(command))).resolves.toEqual(result);
    const conflict = { code: 'IDEMPOTENCY_KEY_REUSED' };
    await expect(
      asActor(actor, () => replay.issue({ ...command, assetId: 'AST-OTHER' })),
    ).rejects.toMatchObject(conflict);
    await expect(
      asActor({ ...actor, userId: 'USR-OTHER' }, () => replay.status(command)),
    ).rejects.toMatchObject(conflict);
    expect(dispatch).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(1);
    const other = { ...actor, organizationId: org.b };
    await expect(asActor(other, () => replay.status(command))).resolves.toEqual({
      status: 'UNVERIFIED',
    });
    await expect(asActor(other, () => replay.issue(command))).resolves.not.toEqual(result);
    await expect(asActor(actor, () => replay.issue(command))).resolves.toEqual(result);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const where = { organizationId: org.a };
    const rows = await asActor(actor, async () => first.client.idempotencyKey.findMany({ where }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      state: 'COMPLETED',
      responseBody: result,
      expiresAt: new Date('9999-12-31T23:59:59.999Z'),
    });
    for (const value of [command.idempotencyKey, command.assetId, actor.userId, 'premiumMinor']) {
      expect(JSON.stringify(rows)).not.toContain(value);
    }
    // A valid-looking replacement reference must not redirect a replay.
    await asActor(actor, async () =>
      first.client.idempotencyKey.updateMany({
        where: { ...where, endpoint: rows[0].endpoint, key: rows[0].key },
        data: { responseBody: { status: 'SIMULATED', reference: 'SIM-' + randomUUID() } },
      }),
    );
    await expect(asActor(actor, () => replay.issue(command))).rejects.toMatchObject({
      status: 500,
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it.each(['lost', 'malformed'])('reconciles a %s sale reply across clients', async (failure) => {
    const { actor, command, provider, acknowledge, simulate, adapters } = setup();
    const lookup = jest.spyOn(provider, 'lookup');
    let reference: string | undefined;
    simulate.mockImplementationOnce(async (binding) => {
      reference = (await acknowledge(binding)).reference;
      if (failure === 'malformed') return { source: 'FIXTURE', binding, reference: 'invalid' };
      throw new Error('fixture disconnected after recording');
    });

    const uncertain = { status: 'UNVERIFIED' };
    await expect(asActor(actor, () => adapters[0].issue(command))).resolves.toEqual(uncertain);
    const cold = adapters[2];
    await expect(
      asActor({ ...actor, userId: id('USR') }, () => cold.status(command)),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    await asActor(actor, async () => {
      const where = { organizationId: actor.organizationId };
      const attempts = () =>
        restarted.client.idempotencyKey.findMany({
          where,
          select: { state: true, responseBody: true },
        });
      await expect(Promise.all([cold.issue(command), adapters[1].issue(command)])).resolves.toEqual(
        [uncertain, uncertain],
      );
      expect(lookup).not.toHaveBeenCalled();
      lookup.mockResolvedValueOnce({
        source: 'FIXTURE',
        binding: 'other',
        reference: randomUUID(),
      });
      await expect(cold.status(command)).resolves.toEqual(uncertain);
      await expect(attempts()).resolves.toEqual([
        { state: 'COMPLETED', responseBody: { status: 'TIMED_OUT' } },
      ]);
      const receipt = { status: 'SIMULATED', reference: `SIM-${reference}` };
      await expect(cold.status(command)).resolves.toEqual(receipt);
      await expect(adapters[1].issue(command)).resolves.toEqual(receipt);
      await expect(attempts()).resolves.toEqual([{ state: 'COMPLETED', responseBody: receipt }]);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls).toEqual([simulate.mock.calls[0], simulate.mock.calls[0]]);
      await expect(restarted.client.insurancePolicy.count({ where })).resolves.toBe(0);
      await expect(restarted.client.assetTimelineEntry.count({ where })).resolves.toBe(0);
      await expect(restarted.client.outboxMessage.count({ where })).resolves.toBe(0);
    });
  });

  it('requires explicit lookup after timeout and persists verified late evidence', async () => {
    const { actor, command, provider, simulate, stores, adapters } = setup();
    const lookup = jest.spyOn(provider, 'lookup');
    simulate.mockImplementationOnce(() => new Promise(() => {}));
    await asActor(actor, async () => {
      const uncertain = { status: 'UNVERIFIED' };
      await expect(adapters[0].issue(command)).resolves.toEqual(uncertain);
      await expect(adapters[2].issue(command)).resolves.toEqual(uncertain);
      expect(lookup).not.toHaveBeenCalled();
      const reference = randomUUID();
      // A stale lookup on another replica cannot overwrite the first verified response.
      lookup.mockImplementationOnce(async (binding) => ({
        source: 'FIXTURE',
        binding,
        reference: randomUUID(),
      }));
      lookup.mockImplementationOnce(async (binding) => ({ source: 'FIXTURE', binding, reference }));
      const finish = stores[2].finish.bind(stores[2]);
      jest.spyOn(stores[2], 'finish').mockImplementationOnce(async (...args) => {
        await expect(adapters[1].status(command)).resolves.toEqual({
          status: 'SIMULATED',
          reference: 'SIM-' + reference,
        });
        return finish(...args);
      });
      const result = await adapters[2].status(command);
      expect(result).toEqual({ status: 'SIMULATED', reference: 'SIM-' + reference });
      await expect(adapters[1].issue(command)).resolves.toEqual(result);
      expect(simulate).toHaveBeenCalledTimes(1);
    });
  });

  it('never dispatches on an ambiguous insert, even if a different client retries', async () => {
    const { actor, command, simulate, stores, adapters } = setup();
    const claim = stores[0].claim.bind(stores[0]);
    jest.spyOn(stores[0], 'claim').mockImplementationOnce(async (request) => {
      await claim(request);
      throw new Error('confidential');
    });
    await asActor(actor, async () => {
      await expect(adapters[0].issue(command)).rejects.toMatchObject({
        message: 'Insurance simulation store unavailable',
      });
      const offer = { ...selection.offer, premiumMinor: '1' };
      await expect(
        adapters[1].issue({ ...command, selection: { ...selection, offer } }),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      await expect(adapters[2].issue(command)).resolves.toEqual({ status: 'UNVERIFIED' });
      expect(simulate).not.toHaveBeenCalled();
    });
  });

  it('retains the claim if the process loses the completion write', async () => {
    const { actor, command, simulate, stores, adapters } = setup();
    jest.spyOn(stores[0], 'finish').mockRejectedValueOnce(new Error('confidential'));
    await asActor(actor, async () => {
      await expect(adapters[0].issue(command)).rejects.toMatchObject({
        message: 'Insurance simulation store unavailable',
      });
      await expect(adapters[2].issue(command)).resolves.toEqual({ status: 'UNVERIFIED' });
      expect(simulate).toHaveBeenCalledTimes(1);
    });
  });
});
