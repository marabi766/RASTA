import { randomUUID } from 'node:crypto';
import { AssetRepository } from '../src/asset/asset.repository';
import { AssetService } from '../src/asset/asset.service';
import { createInsuranceService } from '../src/insurance/insurance.service';
import { NewSaleAttemptStore } from '../src/insurance/new-sale-attempt-store';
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

  async function setup() {
    const org = tenants();
    const actor = { organizationId: org.a, userId: 'USR-ITEST-MANAGER' };
    const audit = { organizationId: org.a, createdBy: actor.userId, updatedBy: actor.userId };
    const provider = new FixtureNewSaleProvider();
    // The fixture receives the request, but the original caller loses the reply.
    const receive = provider.simulate.bind(provider);
    const simulate = jest.spyOn(provider, 'simulate').mockImplementationOnce(async (binding) => {
      await receive(binding);
      return new Promise<never>(() => {});
    });
    const lookup = jest.spyOn(provider, 'lookup');
    const replicas = [first, second, restarted].map((client) => {
      const repository = new AssetRepository(client);
      const assets = new AssetService(repository, undefined, clearingOwners());
      const insurance = createInsuranceService(repository, assets, {
        EXPIRY_WARNING_DAYS: 30,
        RASTA_PROVINCE_PROFILE: { provinceId: 'sample', modules: ['insurance'] },
      });
      const store = new NewSaleAttemptStore(client);
      const adapter = new RenewalIssuanceAdapter(insurance, provider, timeoutMs, store);
      return { repository, assets, insurance, store, adapter };
    });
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
          select: { endpoint: true, key: true, requestHash: true, state: true, responseBody: true },
        }),
      );
    return { org, actor, policy, command, replicas, simulate, lookup, attempts };
  }

  it('dispatches once across competing clients and recovers only by explicit status after restart', async () => {
    const { org, actor, policy, command, replicas, simulate, lookup, attempts } = await setup();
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
    const { adapter, insurance } = replicas[2];
    await expect(asActor(actor, () => adapter.issue(command))).resolves.toEqual(unverified);
    const binding = simulate.mock.calls[0][0];
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    const row = {
      endpoint: 'insurance:renewal:fixture:v1',
      key: expect.stringMatching(/^[a-f0-9]{64}$/),
      requestHash: binding,
      state: 'COMPLETED',
    };
    await expect(attempts()).resolves.toEqual([{ ...row, responseBody: { status: 'TIMED_OUT' } }]);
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

    const result = await asActor(actor, () => adapter.status(command));
    expect(result).toEqual({ status: 'SIMULATED', reference: expect.stringMatching(/^SIM-/) });
    expect(lookup).toHaveBeenCalledWith(binding);
    expect(lookup).toHaveBeenCalledTimes(1);
    await expect(attempts()).resolves.toEqual([{ ...row, responseBody: result }]);

    const cold = new FixtureNewSaleProvider();
    const dispatch = jest.spyOn(cold, 'simulate');
    const probe = jest.spyOn(cold, 'lookup');
    const replay = new RenewalIssuanceAdapter(
      insurance,
      cold,
      timeoutMs,
      new NewSaleAttemptStore(second),
    );
    await asActor(actor, async () => {
      await expect(replay.issue(command)).resolves.toEqual(result);
      await expect(replay.status(command)).resolves.toEqual(result);
      const where = { organizationId: org.a };
      await expect(second.client.insurancePolicy.findMany({ where })).resolves.toEqual([policy]);
      await expect(second.client.outboxMessage.count({ where })).resolves.toBe(0);
    });
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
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
