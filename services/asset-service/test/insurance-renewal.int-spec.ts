import { randomUUID } from 'node:crypto';
import { AssetRepository } from '../src/asset/asset.repository';
import { AssetService } from '../src/asset/asset.service';
import { createInsuranceService } from '../src/insurance/insurance.service';
import { NewSaleAttemptStore, type Simulation } from '../src/insurance/new-sale-attempt-store';
import { FixtureNewSaleProvider } from '../src/insurance/new-sale-issuance';
import { RenewalIssuanceAdapter } from '../src/insurance/renewal-issuance';
import { asActor, id, newPrisma, tenants } from './helpers';
import { clearingOwners } from './transfer-clearance.fake';

const dayMs = 86_400_000;
const timeoutMs = 100;
const unverified = { status: 'UNVERIFIED' };

describe('durable fixture renewal', () => {
  const first = newPrisma();
  const second = newPrisma();
  const restarted = newPrisma();
  afterAll(async () => {
    await Promise.all([first.stop(), second.stop(), restarted.stop()]);
  });

  async function setup({ loseReply = true } = {}) {
    const org = tenants();
    const actor = { organizationId: org.a, userId: 'USR-ITEST-MANAGER' };
    const audit = { organizationId: org.a, createdBy: actor.userId, updatedBy: actor.userId };
    const provider = new FixtureNewSaleProvider();
    const receive = provider.simulate.bind(provider);
    const simulate = jest.spyOn(provider, 'simulate');
    if (loseReply) {
      simulate.mockImplementationOnce(async (binding) => {
        await receive(binding);
        return new Promise<never>(() => {});
      });
    }
    const lookup = jest.spyOn(provider, 'lookup');
    const replica = (client: ReturnType<typeof newPrisma>) => {
      const repository = new AssetRepository(client);
      const assets = new AssetService(repository, undefined, clearingOwners());
      const insurance = createInsuranceService(repository, assets, {
        EXPIRY_WARNING_DAYS: 30,
        RASTA_PROVINCE_PROFILE: { provinceId: 'sample', modules: ['insurance'] },
      });
      const store = new NewSaleAttemptStore(client);
      const adapter = new RenewalIssuanceAdapter(insurance, provider, timeoutMs, store);
      return { repository, assets, insurance, store, adapter };
    };
    const replicas = [first, second, restarted].map(replica);
    const { policy, command } = await asActor(actor, async () => {
      const asset = await first.client.asset.create({
        data: { ...audit, id: id('AST'), name: 'لودر آزمون', type: 'LOADER', status: 'ACTIVE' },
      });
      const now = Date.now();
      const policy = await first.client.insurancePolicy.create({
        data: {
          ...audit,
          id: id('INS'),
          assetId: asset.id,
          ownershipGeneration: asset.ownershipGeneration,
          policyNumber: id('POL'),
          insurerName: 'بیمه نمونه',
          coverage: 'THIRD_PARTY',
          premiumMinor: 123_456n,
          insuredValueMinor: 987_654_321n,
          validFrom: new Date(now - dayMs),
          validTo: new Date(now + dayMs),
        },
      });
      const { window, offers } = await replicas[0].insurance.compareQuotes(
        asset.id,
        policy.id,
        asset.ownershipGeneration,
      );
      return {
        policy,
        command: {
          assetId: asset.id,
          renewalPolicyId: policy.id,
          ownershipGeneration: asset.ownershipGeneration,
          idempotencyKey: randomUUID(),
          selection: { kind: 'REVIEWED', sample: 'sampleA', window, offer: offers.sampleA },
        },
      };
    });
    const attempts = () =>
      asActor(actor, () =>
        restarted.client.idempotencyKey.findMany({
          where: { organizationId: org.a },
          select: {
            endpoint: true,
            key: true,
            requestHash: true,
            state: true,
            claimToken: true,
            responseStatus: true,
            responseBody: true,
          },
        }),
      );
    const expectRestrictedLookup = async (adapter: RenewalIssuanceAdapter): Promise<void> => {
      await expect(
        asActor({ ...actor, organizationId: org.b }, () => adapter.status(command)),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        asActor({ ...actor, roles: ['DRIVER'] }, () => adapter.status(command)),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        asActor({ ...actor, userId: 'USR-OTHER' }, () => adapter.status(command)),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      expect(lookup).not.toHaveBeenCalled();
    };
    const expectColdReplay = async (result: Simulation): Promise<void> => {
      const cold = new FixtureNewSaleProvider();
      const dispatch = jest.spyOn(cold, 'simulate');
      const probe = jest.spyOn(cold, 'lookup');
      const replay = new RenewalIssuanceAdapter(
        replicas[1].insurance,
        cold,
        timeoutMs,
        new NewSaleAttemptStore(second),
      );
      await asActor(actor, async () => {
        await expect(replay.issue(command)).resolves.toEqual(result);
        await expect(replay.status(command)).resolves.toEqual(result);
        const where = { organizationId: org.a };
        await expect(second.client.insurancePolicy.findMany({ where })).resolves.toEqual([policy]);
        await expect(second.client.insuranceClaim.count({ where })).resolves.toBe(0);
        await expect(second.client.assetTimelineEntry.count({ where })).resolves.toBe(0);
        await expect(second.client.outboxMessage.count({ where })).resolves.toBe(0);
      });
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(dispatch).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
    };
    return {
      org,
      actor,
      policy,
      command,
      replicas,
      replica,
      simulate,
      lookup,
      attempts,
      expectRestrictedLookup,
      expectColdReplay,
    };
  }

  it('dispatches once across competing clients and recovers only by explicit status after restart', async () => {
    const {
      actor,
      command,
      replicas,
      simulate,
      lookup,
      attempts,
      expectRestrictedLookup,
      expectColdReplay,
    } = await setup();
    const contenders = replicas.slice(0, 2);
    // Both database reads must miss before either client can claim the key.
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let count = 0;
    for (const { store } of contenders) {
      const claim = store.claim.bind(store);
      jest.spyOn(store, 'claim').mockImplementationOnce(async (request) => {
        if (++count === contenders.length) release();
        await ready;
        return claim(request);
      });
    }
    const race = contenders.map(({ adapter }) => asActor(actor, () => adapter.issue(command)));
    await expect(Promise.all(race)).resolves.toEqual([unverified, unverified]);
    const { adapter } = replicas[2];
    await expect(asActor(actor, () => adapter.issue(command))).resolves.toEqual(unverified);
    const binding = simulate.mock.calls[0][0];
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    const row = {
      endpoint: 'insurance:renewal:fixture:v1',
      key: expect.stringMatching(/^[a-f0-9]{64}$/),
      requestHash: binding,
      state: 'COMPLETED',
      claimToken: expect.stringMatching(/^[a-f0-9]{64}$/),
      responseStatus: 200,
    };
    await expect(attempts()).resolves.toEqual([{ ...row, responseBody: { status: 'TIMED_OUT' } }]);
    await expectRestrictedLookup(adapter);

    const result = await asActor(actor, () => adapter.status(command));
    expect(result).toEqual({ status: 'SIMULATED', reference: expect.stringMatching(/^SIM-/) });
    expect(lookup).toHaveBeenCalledWith(binding);
    expect(lookup).toHaveBeenCalledTimes(1);
    await expect(attempts()).resolves.toEqual([{ ...row, responseBody: result }]);

    await expectColdReplay(result);
  });

  it('recovers the original reference after dispatch succeeds but saving the result fails', async () => {
    const {
      actor,
      command,
      replica,
      simulate,
      lookup,
      attempts,
      expectRestrictedLookup,
      expectColdReplay,
    } = await setup({
      loseReply: false,
    });
    const original = newPrisma();
    const { store, adapter } = replica(original);
    // Fail only the completion write. The claim has already committed in PostgreSQL.
    const finish = jest.spyOn(store, 'finish').mockRejectedValueOnce(new Error('private detail'));
    try {
      await expect(asActor(actor, () => adapter.issue(command))).rejects.toMatchObject({
        message: 'Insurance simulation store unavailable',
      });
    } finally {
      await expect(original.stop()).resolves.toEqual({ drained: true });
    }
    expect(simulate).toHaveBeenCalledTimes(1);
    const dispatch = simulate.mock.results[0];
    if (dispatch.type !== 'return') throw new Error('Expected fixture acknowledgement');
    const { binding, reference } = await dispatch.value;
    const result = { status: 'SIMULATED', reference: `SIM-${reference}` } as const;
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    expect(simulate).toHaveBeenCalledWith(binding);
    expect(finish).toHaveBeenCalledTimes(1);
    const [request, claimToken, outcome] = finish.mock.calls[0];
    expect(request.requestHash).toBe(binding);
    expect(request.key).toMatch(/^[a-f0-9]{64}$/);
    expect(outcome).toEqual(result);
    const row = {
      endpoint: 'insurance:renewal:fixture:v1',
      key: request.key,
      requestHash: binding,
    };
    const pending = [
      { ...row, state: 'IN_PROGRESS', claimToken, responseStatus: null, responseBody: null },
    ];
    await expect(attempts()).resolves.toEqual(pending);

    const fresh = newPrisma();
    try {
      const recovery = replica(fresh).adapter;
      await expect(asActor(actor, () => recovery.issue(command))).resolves.toEqual(unverified);
      await expectRestrictedLookup(recovery);
      const check = () => asActor(actor, () => recovery.status(command));
      lookup.mockResolvedValueOnce({
        source: 'FIXTURE',
        binding: (binding[0] === '0' ? '1' : '0') + binding.slice(1),
        reference: randomUUID(),
      });
      await expect(check()).resolves.toEqual(unverified);
      await expect(attempts()).resolves.toEqual(pending);
      await expect(check()).resolves.toEqual(result);
      expect(lookup.mock.calls).toEqual([[binding], [binding]]);
    } finally {
      await expect(fresh.stop()).resolves.toEqual({ drained: true });
    }
    await expectColdReplay(result);
    await expect(attempts()).resolves.toEqual([
      {
        ...row,
        state: 'COMPLETED',
        claimToken: expect.stringMatching(/^[a-f0-9]{64}$/),
        responseStatus: 200,
        responseBody: result,
      },
    ]);
  });

  it.each([
    { change: 'transfer', status: 404 },
    { change: 'expiry', status: 422 },
  ])('refuses to recover or redispatch after $change', async ({ change, status }) => {
    const { org, actor, policy, command, replicas, simulate, lookup, attempts } = await setup();
    const { adapter, assets, repository } = replicas[0];
    await expect(asActor(actor, () => adapter.issue(command))).resolves.toEqual(unverified);
    const before = await attempts();
    if (change === 'transfer') {
      await repository.upsertOrganizationRef({
        id: org.b,
        name: 'سازمان آزمون',
        type: 'DEHYARI',
        status: 'ACTIVE',
        sourceEvent: 'itest',
      });
      await asActor({ ...actor, roles: ['ORGANIZATION_ADMIN'] }, () =>
        assets.transfer(policy.assetId, { toOrganizationId: org.b, reason: 'آزمون انتقال' }),
      );
    } else {
      await expect(
        asActor(actor, () =>
          first.client.insurancePolicy.updateMany({
            where: { organizationId: org.a, id: policy.id },
            data: { validTo: new Date(Date.now() - 1) },
          }),
        ),
      ).resolves.toEqual({ count: 1 });
    }
    const replay = replicas[2].adapter;
    await asActor(actor, async () => {
      await expect(replay.status(command)).rejects.toMatchObject({ status });
      await expect(replay.issue(command)).rejects.toMatchObject({ status });
    });
    await expect(attempts()).resolves.toEqual(before);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });
});
