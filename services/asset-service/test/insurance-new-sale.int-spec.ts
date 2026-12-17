import { randomUUID } from 'node:crypto';
import { NewSaleAttemptStore } from '../src/insurance/new-sale-attempt-store';
import { FixtureNewSaleProvider, NewSaleIssuanceAdapter } from '../src/insurance/new-sale-issuance';
import { FixtureInsuranceComparison } from '../src/insurance/insurance-quotes';
import { asActor, newPrisma, tenants } from './helpers';

const comparison = new FixtureInsuranceComparison().compare(new Date('2028-02-28T12:00:00Z'));
const insurance = { compareQuotes: async () => comparison };
const selection = {
  kind: 'REVIEWED',
  sample: 'sampleA',
  window: comparison.window,
  offer: comparison.offers.sampleA,
};
const timeoutMs = 100;

describe('durable fixture issuance', () => {
  const first = newPrisma();
  const second = newPrisma();
  const restarted = newPrisma();
  afterAll(async () => {
    await Promise.all([first.stop(), second.stop(), restarted.stop()]);
  });

  function setup() {
    const org = tenants();
    const actor = { organizationId: org.a, userId: 'USR-ITEST-MANAGER' };
    const command = { assetId: 'AST-ITEST', idempotencyKey: randomUUID(), selection };
    const provider = new FixtureNewSaleProvider();
    const simulate = jest.spyOn(provider, 'simulate');
    const stores = [first, second, restarted].map((client) => new NewSaleAttemptStore(client));
    const adapters = stores.map(
      (store) => new NewSaleIssuanceAdapter(insurance, provider, timeoutMs, store),
    );
    return { org, actor, command, provider, simulate, stores, adapters };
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
